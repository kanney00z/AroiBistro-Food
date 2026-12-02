import { RealtimeChannel } from '@supabase/supabase-js';
import {
  Category,
  MenuItem,
  Order,
  OrderStatus,
  PromoCode,
  RestaurantSettings,
  Table,
} from '../types';
import {
  getSupabase,
  getStoredSupabaseConfig,
  dbRowToOrder,
  orderToDbRow,
  dbRowToMenuItem,
  menuItemToDbRow,
  dbRowToTable,
  tableToDbRow,
} from './supabaseService';

// Unique client identifier to avoid echo loops
export const CLIENT_ID = `client_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

export type RealtimeEventType =
  | 'ORDER_CREATED'
  | 'ORDER_STATUS_CHANGED'
  | 'ORDER_UPDATED'
  | 'ORDER_DELETED'
  | 'ALL_COMPLETED_ORDERS_CLEARED'
  | 'MENU_ITEM_CREATED'
  | 'MENU_ITEM_UPDATED'
  | 'MENU_ITEM_DELETED'
  | 'MENU_ITEM_STOCK_TOGGLED'
  | 'TABLE_STATUS_CHANGED'
  | 'TABLE_CREATED'
  | 'TABLE_UPDATED'
  | 'TABLE_DELETED'
  | 'TABLE_BILL_CLEARED'
  | 'TABLE_GUEST_COUNT_CHANGED'
  | 'CATEGORY_CREATED'
  | 'CATEGORY_UPDATED'
  | 'CATEGORY_DELETED'
  | 'PROMO_CREATED'
  | 'PROMO_TOGGLED'
  | 'PROMO_DELETED'
  | 'PROMO_UPDATED'
  | 'SETTINGS_UPDATED'
  | 'FULL_STATE_PULL_REQUEST'
  | 'FULL_STATE_SYNC';

export interface RealtimeMessage {
  type: RealtimeEventType;
  senderId: string;
  timestamp: string;
  payload: any;
}

export interface FullStateSyncPayload {
  orders?: Order[];
  menuItems?: MenuItem[];
  tables?: Table[];
  categories?: Category[];
  promos?: PromoCode[];
  settings?: RestaurantSettings;
  isBackground?: boolean;
}

export interface RealtimeListenerCallbacks {
  onOrderCreated?: (order: Order) => void;
  onOrderStatusChanged?: (orderId: string, status: OrderStatus, updatedOrder?: Order) => void;
  onOrderUpdated?: (order: Order) => void;
  onOrderDeleted?: (orderId: string) => void;
  onAllCompletedOrdersCleared?: () => void;
  onMenuItemCreated?: (item: MenuItem) => void;
  onMenuItemUpdated?: (item: MenuItem) => void;
  onMenuItemDeleted?: (itemId: string) => void;
  onTableCreated?: (table: Table) => void;
  onTableUpdated?: (table: Table) => void;
  onTableDeleted?: (tableId: string) => void;
  onTableStatusChanged?: (tableId: string, status: Table['status']) => void;
  onTableBillCleared?: (tableIdOrNumber: string) => void;
  onCategoryUpdated?: (categories: Category[]) => void;
  onCategoryDeleted?: (categoryId: string) => void;
  onPromoUpdated?: (promos: PromoCode[]) => void;
  onPromoDeleted?: (code: string) => void;
  onSettingsUpdated?: (settings: RestaurantSettings) => void;
  onFullStateSync?: (state: FullStateSyncPayload) => void;
  onConnectionStatusChange?: (
    status: 'connected' | 'connecting' | 'disconnected' | 'not_configured' | 'error',
    detail?: string
  ) => void;
}

const MAX_ORDERS_PULL = 100;
const SYNC_COOLDOWN_MS = 10000;
const SELF_ECHO_TTL_MS = 3500;

class RealtimeSyncManager {
  private channel: RealtimeChannel | null = null;
  private localBroadcastChannel: BroadcastChannel | null = null;
  private callbacks: RealtimeListenerCallbacks = {};
  private connectionStatus: 'connected' | 'connecting' | 'disconnected' | 'not_configured' | 'error' = 'not_configured';
  private autoSyncInterval: ReturnType<typeof setInterval> | null = null;
  private isSilentSyncing = false;
  private lastPullTimestamp = 0;
  private lastReconnectAttempt = 0;

  // Per-slice signatures so unchanged slices never trigger state replacement or re-renders
  private sliceSignatures = {
    orders: '',
    menuItems: '',
    tables: '',
    categories: '',
    promos: '',
    settings: '',
  };

  // Coalesced per-key write queue (latest task wins if multiple updates queue while in-flight)
  private activeWriteKeys = new Set<string>();
  private pendingWriteTasks = new Map<string, () => Promise<void>>();

  // Track recent local writes to ignore redundant Postgres self-echoes
  private recentLocalWrites = new Map<string, number>();

  // Debounce timers for rapid updates
  private settingsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private categoryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private promoRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // 1. Initialize standard Web BroadcastChannel for instant local multi-tab sync
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        this.localBroadcastChannel = new BroadcastChannel('aroibistro_realtime_local_bus');
        this.localBroadcastChannel.onmessage = (event) => {
          this.handleIncomingMessage(event.data);
        };
      } catch (err) {
        console.warn('BroadcastChannel not supported in this environment:', err);
      }
    }

    // 2. Wake-up sync with cooldown so rapid tab-switching does not hammer DB
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', () => {
        this.syncLatestSilently(false);
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          this.syncLatestSilently(false);
        }
      });

      window.addEventListener('online', () => {
        this.initRealtime();
        this.syncLatestSilently(true);
      });
    }

    // 3. Adaptive lightweight background reconciliation loop
    if (typeof window !== 'undefined') {
      let tickCount = 0;
      this.autoSyncInterval = setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        const cfg = getStoredSupabaseConfig();
        if (!cfg.url || !cfg.anonKey) return;

        tickCount += 1;

        // If WebSocket is connected, reconcile gently once every 60s (4 ticks x 15s)
        if (this.connectionStatus === 'connected') {
          if (tickCount % 4 === 0) {
            this.syncLatestSilently(false);
          }
          return;
        }

        // If disconnected/error, poll fallback every 15s and attempt WebSocket recovery every 30s
        this.syncLatestSilently(false);
        if (
          (this.connectionStatus === 'disconnected' || this.connectionStatus === 'error') &&
          Date.now() - this.lastReconnectAttempt > 30000
        ) {
          this.initRealtime();
        }
      }, 15000);
    }
  }

  public setCallbacks(callbacks: RealtimeListenerCallbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public getStatus() {
    return this.connectionStatus;
  }

  private markLocalWrite(key: string) {
    this.recentLocalWrites.set(key, Date.now());
    if (this.recentLocalWrites.size > 200) {
      const now = Date.now();
      for (const [k, ts] of this.recentLocalWrites.entries()) {
        if (now - ts > SELF_ECHO_TTL_MS) {
          this.recentLocalWrites.delete(k);
        }
      }
    }
  }

  private isRecentLocalWrite(key: string): boolean {
    const ts = this.recentLocalWrites.get(key);
    if (!ts) return false;
    if (Date.now() - ts < SELF_ECHO_TTL_MS) {
      return true;
    }
    this.recentLocalWrites.delete(key);
    return false;
  }

  /**
   * Coalesced per-key write queue: serializes writes for the same entity ID and
   * collapses intermediate queued writes so only the latest state hits the DB.
   */
  private enqueueWrite(key: string, task: () => Promise<void>) {
    this.pendingWriteTasks.set(key, task);
    if (this.activeWriteKeys.has(key)) {
      return;
    }
    void this.drainWriteKey(key);
  }

  private async drainWriteKey(key: string) {
    this.activeWriteKeys.add(key);
    try {
      while (this.pendingWriteTasks.has(key)) {
        const nextTask = this.pendingWriteTasks.get(key)!;
        this.pendingWriteTasks.delete(key);
        await this.withRetry(nextTask);
      }
    } catch (err) {
      console.warn(`[DB Queue] Failed write for "${key}":`, err);
    } finally {
      this.activeWriteKeys.delete(key);
    }
  }

  private async withRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
    let lastErr: any;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (attempt < maxRetries) {
          const delayMs = 700 * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }
    throw lastErr;
  }

  /**
   * Silent background sync with cooldown & per-slice diffing
   */
  public async syncLatestSilently(force = false): Promise<void> {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible' && !force) {
      return;
    }
    const supabase = getSupabase();
    if (!supabase || this.isSilentSyncing) return;

    const now = Date.now();
    if (!force && now - this.lastPullTimestamp < SYNC_COOLDOWN_MS) {
      return;
    }

    this.isSilentSyncing = true;
    this.lastPullTimestamp = now;

    try {
      const data = await this.pullAllFromSupabase();
      if (!data) return;

      const changedPayload: FullStateSyncPayload = { isBackground: true };
      let hasChanges = false;

      if (data.orders) {
        const sig = `${data.orders.length}_${data.orders
          .map((o) => `${o.id}:${o.orderStatus}:${o.paymentStatus}:${o.total}:${o.roundsCount || 1}`)
          .join(',')}`;
        if (sig !== this.sliceSignatures.orders) {
          this.sliceSignatures.orders = sig;
          changedPayload.orders = data.orders;
          hasChanges = true;
        }
      }

      if (data.menuItems) {
        const sig = `${data.menuItems.length}_${data.menuItems
          .map((m) => `${m.id}:${m.available}:${m.price}:${m.name}`)
          .join(',')}`;
        if (sig !== this.sliceSignatures.menuItems) {
          this.sliceSignatures.menuItems = sig;
          changedPayload.menuItems = data.menuItems;
          hasChanges = true;
        }
      }

      if (data.tables) {
        const sig = data.tables
          .map((t) => `${t.id}:${t.status}:${t.currentOrderId || ''}:${t.guestCount || 0}`)
          .join(',');
        if (sig !== this.sliceSignatures.tables) {
          this.sliceSignatures.tables = sig;
          changedPayload.tables = data.tables;
          hasChanges = true;
        }
      }

      if (data.categories) {
        const sig = data.categories.map((c) => `${c.id}:${c.name}:${c.iconName}`).join(',');
        if (sig !== this.sliceSignatures.categories) {
          this.sliceSignatures.categories = sig;
          changedPayload.categories = data.categories;
          hasChanges = true;
        }
      }

      if (data.promos) {
        const sig = data.promos.map((p) => `${p.code}:${p.active}:${p.value}`).join(',');
        if (sig !== this.sliceSignatures.promos) {
          this.sliceSignatures.promos = sig;
          changedPayload.promos = data.promos;
          hasChanges = true;
        }
      }

      if (data.settings) {
        const sig = JSON.stringify(data.settings);
        if (sig !== this.sliceSignatures.settings) {
          this.sliceSignatures.settings = sig;
          changedPayload.settings = data.settings;
          hasChanges = true;
        }
      }

      if (hasChanges && this.callbacks.onFullStateSync) {
        this.callbacks.onFullStateSync(changedPayload);
      }
    } catch {
      // Silent error handling for background loop
    } finally {
      this.isSilentSyncing = false;
    }
  }

  /**
   * Connect to Supabase Realtime Channels
   */
  public async initRealtime(): Promise<void> {
    this.lastReconnectAttempt = Date.now();
    const config = getStoredSupabaseConfig();
    const supabase = getSupabase();

    if (!config.url || !config.anonKey || !supabase) {
      this.updateStatus('not_configured', 'ยังไม่ได้ระบุ Supabase URL & Key (ทำงานโหมด Local / Multi-tab)');
      return;
    }

    this.updateStatus('connecting', 'กำลังเชื่อมต่อ Supabase Realtime...');

    if (this.channel) {
      try {
        await supabase.removeChannel(this.channel);
      } catch {}
      this.channel = null;
    }

    try {
      this.channel = supabase.channel('aroibistro_live_hub', {
        config: {
          broadcast: { self: false, ack: false },
          presence: { key: CLIENT_ID },
        },
      });

      // 1. Instant WebSocket Broadcast Events across devices
      this.channel.on('broadcast', { event: 'aroibistro_event' }, (payload) => {
        if (payload?.payload) {
          this.handleIncomingMessage(payload.payload);
        }
      });

      // 2. PostgreSQL DB Changes (with self-echo filtering)
      this.channel
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
          this.handlePostgresOrderChange(payload);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'menu_items' }, (payload) => {
          this.handlePostgresMenuChange(payload);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'tables' }, (payload) => {
          this.handlePostgresTableChange(payload);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'categories' }, () => {
          this.schedulePostgresCategoryRefresh();
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'promos' }, () => {
          this.schedulePostgresPromoRefresh();
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'settings' }, (payload) => {
          this.handlePostgresSettingsChange(payload);
        });

      this.channel.subscribe(async (status, err) => {
        if (status === 'SUBSCRIBED') {
          this.updateStatus('connected', 'เชื่อมต่อ Supabase Realtime สำเร็จ (Real-time Live across all devices) 🟢');
          this.syncLatestSilently(true);
        } else if (status === 'TIMED_OUT' || status === 'CHANNEL_ERROR') {
          console.warn('Supabase Realtime status:', status, err);
          this.updateStatus('error', `ไม่สามารถเชื่อมต่อ Realtime: ${err?.message || status}`);
        } else if (status === 'CLOSED') {
          this.updateStatus('disconnected', 'การเชื่อมต่อถูกตัด');
        }
      });

      this.channel.track({
        online_at: new Date().toISOString(),
        client_id: CLIENT_ID,
      });
    } catch (err: any) {
      console.error('Failed to init Supabase realtime channel:', err);
      this.updateStatus('error', err?.message || 'Connection error');
    }
  }

  private updateStatus(
    status: 'connected' | 'connecting' | 'disconnected' | 'not_configured' | 'error',
    detail?: string
  ) {
    this.connectionStatus = status;
    if (this.callbacks.onConnectionStatusChange) {
      this.callbacks.onConnectionStatusChange(status, detail);
    }
  }

  /**
   * Broadcast an event to ALL other devices / tabs in real-time
   */
  public broadcast(type: RealtimeEventType, payload: any) {
    const msg: RealtimeMessage = {
      type,
      senderId: CLIENT_ID,
      timestamp: new Date().toISOString(),
      payload,
    };

    // 1. Local BroadcastChannel for zero-latency multi-tab sync
    if (this.localBroadcastChannel) {
      try {
        this.localBroadcastChannel.postMessage(msg);
      } catch (e) {
        console.warn('Failed to send to local BroadcastChannel:', e);
      }
    }

    // 2. Supabase WebSocket broadcast for cross-device real-time sync (no unnecessary store_events table bloat)
    if (this.channel && this.connectionStatus === 'connected') {
      try {
        this.channel.send({
          type: 'broadcast',
          event: 'aroibistro_event',
          payload: msg,
        });
      } catch (e) {
        console.warn('Failed to send Supabase realtime broadcast:', e);
      }
    }
  }

  private handleIncomingMessage(msg: RealtimeMessage) {
    if (!msg || msg.senderId === CLIENT_ID) {
      return;
    }

    const { type, payload } = msg;

    switch (type) {
      case 'ORDER_CREATED':
        if (payload?.order && this.callbacks.onOrderCreated) {
          this.callbacks.onOrderCreated(payload.order);
        }
        break;
      case 'ORDER_STATUS_CHANGED':
        if (payload?.orderId && payload?.status && this.callbacks.onOrderStatusChanged) {
          this.callbacks.onOrderStatusChanged(payload.orderId, payload.status, payload.updatedOrder);
        }
        break;
      case 'ORDER_UPDATED':
        if (payload?.order && this.callbacks.onOrderUpdated) {
          this.callbacks.onOrderUpdated(payload.order);
        }
        break;
      case 'ORDER_DELETED':
        if (payload?.orderId && this.callbacks.onOrderDeleted) {
          this.callbacks.onOrderDeleted(payload.orderId);
        }
        break;
      case 'ALL_COMPLETED_ORDERS_CLEARED':
        this.callbacks.onAllCompletedOrdersCleared?.();
        break;
      case 'MENU_ITEM_CREATED':
        if (payload?.item && this.callbacks.onMenuItemCreated) {
          this.callbacks.onMenuItemCreated(payload.item);
        }
        break;
      case 'MENU_ITEM_UPDATED':
      case 'MENU_ITEM_STOCK_TOGGLED':
        if (payload?.item && this.callbacks.onMenuItemUpdated) {
          this.callbacks.onMenuItemUpdated(payload.item);
        }
        break;
      case 'MENU_ITEM_DELETED':
        if (payload?.itemId && this.callbacks.onMenuItemDeleted) {
          this.callbacks.onMenuItemDeleted(payload.itemId);
        }
        break;
      case 'TABLE_CREATED':
        if (payload?.table && this.callbacks.onTableCreated) {
          this.callbacks.onTableCreated(payload.table);
        }
        break;
      case 'TABLE_UPDATED':
        if (payload?.table && this.callbacks.onTableUpdated) {
          this.callbacks.onTableUpdated(payload.table);
        }
        break;
      case 'TABLE_DELETED':
        if (payload?.tableId && this.callbacks.onTableDeleted) {
          this.callbacks.onTableDeleted(payload.tableId);
        }
        break;
      case 'TABLE_STATUS_CHANGED':
        if (payload?.tableId && payload?.status && this.callbacks.onTableStatusChanged) {
          this.callbacks.onTableStatusChanged(payload.tableId, payload.status);
        }
        break;
      case 'TABLE_BILL_CLEARED':
        if (payload?.tableIdOrNumber && this.callbacks.onTableBillCleared) {
          this.callbacks.onTableBillCleared(payload.tableIdOrNumber);
        }
        break;
      case 'CATEGORY_UPDATED':
        if (payload?.categories && this.callbacks.onCategoryUpdated) {
          this.callbacks.onCategoryUpdated(payload.categories);
        }
        break;
      case 'CATEGORY_DELETED':
        if (payload?.id && this.callbacks.onCategoryDeleted) {
          this.callbacks.onCategoryDeleted(payload.id);
        }
        if (payload?.categories && this.callbacks.onCategoryUpdated) {
          this.callbacks.onCategoryUpdated(payload.categories);
        }
        break;
      case 'PROMO_UPDATED':
        if (payload?.promos && this.callbacks.onPromoUpdated) {
          this.callbacks.onPromoUpdated(payload.promos);
        }
        break;
      case 'PROMO_DELETED':
        if (payload?.code && this.callbacks.onPromoDeleted) {
          this.callbacks.onPromoDeleted(payload.code);
        }
        if (payload?.promos && this.callbacks.onPromoUpdated) {
          this.callbacks.onPromoUpdated(payload.promos);
        }
        break;
      case 'SETTINGS_UPDATED':
        if (payload?.settings && this.callbacks.onSettingsUpdated) {
          this.callbacks.onSettingsUpdated(payload.settings);
        }
        break;
      case 'FULL_STATE_SYNC':
        if (payload && this.callbacks.onFullStateSync) {
          this.callbacks.onFullStateSync(payload);
        }
        break;
      default:
        break;
    }
  }

  private handlePostgresOrderChange(payload: any) {
    if (!payload) return;
    const { eventType, new: newRow, old: oldRow } = payload;
    const id = newRow?.id || oldRow?.id;
    if (id && this.isRecentLocalWrite(`order:${id}`)) return;

    if (eventType === 'INSERT' && newRow) {
      this.callbacks.onOrderCreated?.(dbRowToOrder(newRow));
    } else if (eventType === 'UPDATE' && newRow) {
      this.callbacks.onOrderUpdated?.(dbRowToOrder(newRow));
    } else if (eventType === 'DELETE' && oldRow?.id) {
      this.callbacks.onOrderDeleted?.(oldRow.id);
    }
  }

  private handlePostgresMenuChange(payload: any) {
    if (!payload) return;
    const { eventType, new: newRow, old: oldRow } = payload;
    const id = newRow?.id || oldRow?.id;
    if (id && this.isRecentLocalWrite(`menu:${id}`)) return;

    if (eventType === 'INSERT' && newRow) {
      this.callbacks.onMenuItemCreated?.(dbRowToMenuItem(newRow));
    } else if (eventType === 'UPDATE' && newRow) {
      this.callbacks.onMenuItemUpdated?.(dbRowToMenuItem(newRow));
    } else if (eventType === 'DELETE' && oldRow?.id) {
      this.callbacks.onMenuItemDeleted?.(oldRow.id);
    }
  }

  private handlePostgresTableChange(payload: any) {
    if (!payload) return;
    const { eventType, new: newRow, old: oldRow } = payload;
    const id = newRow?.id || oldRow?.id;
    if (id && this.isRecentLocalWrite(`table:${id}`)) return;

    if (eventType === 'INSERT' && newRow) {
      this.callbacks.onTableCreated?.(dbRowToTable(newRow));
    } else if (eventType === 'UPDATE' && newRow) {
      const table = dbRowToTable(newRow);
      this.callbacks.onTableUpdated?.(table);
      this.callbacks.onTableStatusChanged?.(table.id, table.status);
      if (table.status === 'available') {
        this.callbacks.onTableBillCleared?.(table.id);
      }
    } else if (eventType === 'DELETE' && oldRow?.id) {
      this.callbacks.onTableDeleted?.(oldRow.id);
    }
  }

  private schedulePostgresCategoryRefresh() {
    if (this.isRecentLocalWrite('categories')) return;
    if (this.categoryRefreshTimer) clearTimeout(this.categoryRefreshTimer);
    this.categoryRefreshTimer = setTimeout(async () => {
      const supabase = getSupabase();
      if (!supabase) return;
      try {
        const { data } = await supabase
          .from('categories')
          .select('*')
          .order('display_order', { ascending: true });
        if (data && this.callbacks.onCategoryUpdated) {
          const cats: Category[] = data.map((c: any) => ({
            id: c.id,
            name: c.name,
            nameEn: c.name_en || '',
            iconName: c.icon_name || c.icon || 'Utensils',
            description: c.description || '',
          }));
          this.callbacks.onCategoryUpdated(cats);
        }
      } catch (e) {
        console.warn('Failed to refresh categories on postgres change:', e);
      }
    }, 400);
  }

  private schedulePostgresPromoRefresh() {
    if (this.isRecentLocalWrite('promos')) return;
    if (this.promoRefreshTimer) clearTimeout(this.promoRefreshTimer);
    this.promoRefreshTimer = setTimeout(async () => {
      const supabase = getSupabase();
      if (!supabase) return;
      try {
        const { data } = await supabase.from('promos').select('*');
        if (data && this.callbacks.onPromoUpdated) {
          const promoList: PromoCode[] = data.map((p: any) => ({
            code: p.code,
            discountType: p.discount_type,
            value: Number(p.value),
            minOrder: Number(p.min_order),
            maxDiscount: p.max_discount ? Number(p.max_discount) : undefined,
            active: p.active !== false,
            description: p.description || p.title || '',
          }));
          this.callbacks.onPromoUpdated(promoList);
        }
      } catch (e) {
        console.warn('Failed to refresh promos on postgres change:', e);
      }
    }, 400);
  }

  private handlePostgresSettingsChange(payload: any) {
    if (!payload || this.isRecentLocalWrite('settings')) return;
    const { new: newRow } = payload;
    if (newRow?.data) {
      const settings = typeof newRow.data === 'string' ? JSON.parse(newRow.data) : newRow.data;
      this.callbacks.onSettingsUpdated?.(settings);
    }
  }

  /**
   * Async database synchronization methods (Coalesced, Ordered, Retry-safe)
   */
  public persistOrder(order: Order): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite(`order:${order.id}`);
    this.enqueueWrite(`order:${order.id}`, async () => {
      const row = orderToDbRow(order);
      const { error } = await supabase.from('orders').upsert(row, { onConflict: 'id' });
      if (error) throw error;
    });
  }

  public deleteOrder(orderId: string): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite(`order:${orderId}`);
    this.enqueueWrite(`order:${orderId}`, async () => {
      const { error } = await supabase.from('orders').delete().eq('id', orderId);
      if (error) throw error;
    });
  }

  public persistMenuItem(item: MenuItem): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite(`menu:${item.id}`);
    this.enqueueWrite(`menu:${item.id}`, async () => {
      const row = menuItemToDbRow(item);
      const { error } = await supabase.from('menu_items').upsert(row, { onConflict: 'id' });
      if (error) throw error;
    });
  }

  public deleteMenuItem(itemId: string): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite(`menu:${itemId}`);
    this.enqueueWrite(`menu:${itemId}`, async () => {
      const { error } = await supabase.from('menu_items').delete().eq('id', itemId);
      if (error) throw error;
    });
  }

  public deleteTable(tableId: string): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite(`table:${tableId}`);
    this.enqueueWrite(`table:${tableId}`, async () => {
      const { error } = await supabase.from('tables').delete().eq('id', tableId);
      if (error) throw error;
    });
  }

  public clearAllCompletedOrders(): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.enqueueWrite('orders:clear_completed', async () => {
      const { error } = await supabase.from('orders').delete().eq('order_status', 'completed');
      if (error) throw error;
    });
  }

  public persistTable(table: Table): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite(`table:${table.id}`);
    this.enqueueWrite(`table:${table.id}`, async () => {
      const row = tableToDbRow(table);
      const { error } = await supabase.from('tables').upsert(row, { onConflict: 'id' });
      if (error) throw error;
    });
  }

  public persistAllTables(tables: Table[]): void {
    const supabase = getSupabase();
    if (!supabase) return;

    tables.forEach((t) => this.markLocalWrite(`table:${t.id}`));
    this.enqueueWrite('tables:batch', async () => {
      if (tables.length > 0) {
        const rows = tables.map(tableToDbRow);
        const { error } = await supabase.from('tables').upsert(rows, { onConflict: 'id' });
        if (error) throw error;
      }

      const currentIds = new Set(tables.map((t) => t.id));
      const { data: allDbTables } = await supabase.from('tables').select('id');
      if (allDbTables && allDbTables.length > 0) {
        const toDeleteIds = allDbTables.filter((t: any) => !currentIds.has(t.id)).map((t: any) => t.id);
        if (toDeleteIds.length > 0) {
          await supabase.from('tables').delete().in('id', toDeleteIds);
        }
      }
    });
  }

  public persistSettings(settings: RestaurantSettings): void {
    const supabase = getSupabase();
    if (!supabase) return;

    if (this.settingsDebounceTimer) {
      clearTimeout(this.settingsDebounceTimer);
    }

    this.settingsDebounceTimer = setTimeout(() => {
      this.markLocalWrite('settings');
      this.enqueueWrite('settings', async () => {
        const { error } = await supabase.from('settings').upsert(
          {
            id: 'current_settings',
            data: settings,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'id' }
        );
        if (error) throw error;
      });
    }, 500);
  }

  public deleteCategory(id: string): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite('categories');
    this.enqueueWrite(`category:del:${id}`, async () => {
      const { error } = await supabase.from('categories').delete().eq('id', id);
      if (error) throw error;
    });
  }

  public persistCategories(categories: Category[]): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite('categories');
    this.enqueueWrite('categories:batch', async () => {
      if (categories.length > 0) {
        const rows = categories.map((c, idx) => ({
          id: c.id,
          name: c.name,
          name_en: c.nameEn || null,
          icon_name: c.iconName || 'Utensils',
          description: c.description || null,
          display_order: idx,
          updated_at: new Date().toISOString(),
        }));
        const { error } = await supabase.from('categories').upsert(rows, { onConflict: 'id' });
        if (error) throw error;
      }

      const currentIds = new Set(categories.map((c) => c.id));
      const { data: allDbCats } = await supabase.from('categories').select('id');
      if (allDbCats && allDbCats.length > 0) {
        const toDeleteIds = allDbCats.filter((c: any) => !currentIds.has(c.id)).map((c: any) => c.id);
        if (toDeleteIds.length > 0) {
          await supabase.from('categories').delete().in('id', toDeleteIds);
        }
      }
    });
  }

  public deletePromo(code: string): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite('promos');
    this.enqueueWrite(`promo:del:${code}`, async () => {
      const { error } = await supabase.from('promos').delete().ilike('code', code.trim());
      if (error) throw error;
    });
  }

  public persistPromos(promos: PromoCode[]): void {
    const supabase = getSupabase();
    if (!supabase) return;

    this.markLocalWrite('promos');
    this.enqueueWrite('promos:batch', async () => {
      if (promos.length > 0) {
        const rows = promos.map((p) => ({
          code: p.code,
          discount_type: p.discountType,
          value: p.value,
          min_order: p.minOrder,
          max_discount: p.maxDiscount || null,
          active: p.active,
          description: p.description || null,
          updated_at: new Date().toISOString(),
        }));
        const { error } = await supabase.from('promos').upsert(rows, { onConflict: 'code' });
        if (error) throw error;
      }

      const currentCodes = new Set(promos.map((p) => p.code.toUpperCase()));
      const { data: allDbPromos } = await supabase.from('promos').select('code');
      if (allDbPromos && allDbPromos.length > 0) {
        const toDeleteCodes = allDbPromos
          .filter((p: any) => !currentCodes.has(p.code?.toUpperCase()))
          .map((p: any) => p.code);
        if (toDeleteCodes.length > 0) {
          await supabase.from('promos').delete().in('code', toDeleteCodes);
        }
      }
    });
  }

  /**
   * Pull bounded initial/reconciliation data from Supabase tables
   */
  public async pullAllFromSupabase(): Promise<FullStateSyncPayload | null> {
    const supabase = getSupabase();
    if (!supabase) return null;

    try {
      const [
        { data: ordersData, error: ordersErr },
        { data: menuData, error: menuErr },
        { data: tablesData, error: tablesErr },
        { data: categoriesData, error: catErr },
        { data: promosData, error: promoErr },
        { data: settingsData },
      ] = await Promise.all([
        supabase
          .from('orders')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(MAX_ORDERS_PULL),
        supabase.from('menu_items').select('*'),
        supabase.from('tables').select('*'),
        supabase.from('categories').select('*').order('display_order', { ascending: true }),
        supabase.from('promos').select('*'),
        supabase.from('settings').select('*').eq('id', 'current_settings').maybeSingle(),
      ]);

      const result: FullStateSyncPayload = {};

      if (!ordersErr && Array.isArray(ordersData)) {
        result.orders = ordersData.map(dbRowToOrder);
      }
      if (!menuErr && Array.isArray(menuData)) {
        result.menuItems = menuData.map(dbRowToMenuItem);
      }
      if (!tablesErr && Array.isArray(tablesData)) {
        result.tables = tablesData.map(dbRowToTable);
      }
      if (!catErr && Array.isArray(categoriesData)) {
        result.categories = categoriesData.map((c: any) => ({
          id: c.id,
          name: c.name,
          nameEn: c.name_en || '',
          iconName: c.icon_name || c.icon || 'Utensils',
          description: c.description || '',
        }));
      }
      if (!promoErr && Array.isArray(promosData)) {
        result.promos = promosData.map((p: any) => ({
          code: p.code,
          discountType: p.discount_type,
          value: Number(p.value),
          minOrder: Number(p.min_order),
          maxDiscount: p.max_discount ? Number(p.max_discount) : undefined,
          active: p.active !== false,
          description: p.description || p.title || '',
        }));
      }
      if (settingsData?.data) {
        result.settings =
          typeof settingsData.data === 'string' ? JSON.parse(settingsData.data) : settingsData.data;
      }

      return result;
    } catch (err) {
      console.error('Failed to pull data from Supabase:', err);
      return null;
    }
  }

  /**
   * Seed all initial data to Supabase in 1-click
   */
  public async pushAllToSupabase(state: {
    orders: Order[];
    menuItems: MenuItem[];
    tables: Table[];
    categories: Category[];
    promos: PromoCode[];
    settings: RestaurantSettings;
  }): Promise<{ success: boolean; message: string }> {
    const supabase = getSupabase();
    if (!supabase) {
      return { success: false, message: 'ยังไม่ได้เชื่อมต่อ Supabase' };
    }

    try {
      this.markLocalWrite('categories');
      this.markLocalWrite('promos');
      this.markLocalWrite('settings');
      state.menuItems.forEach((m) => this.markLocalWrite(`menu:${m.id}`));
      state.tables.forEach((t) => this.markLocalWrite(`table:${t.id}`));
      state.orders.forEach((o) => this.markLocalWrite(`order:${o.id}`));

      const catRows = state.categories.map((c, idx) => ({
        id: c.id,
        name: c.name,
        name_en: c.nameEn || null,
        icon_name: c.iconName || 'Utensils',
        description: c.description || null,
        display_order: idx,
      }));
      const menuRows = state.menuItems.map(menuItemToDbRow);
      const tableRows = state.tables.map(tableToDbRow);
      const promoRows = state.promos.map((p) => ({
        code: p.code,
        discount_type: p.discountType,
        value: p.value,
        min_order: p.minOrder,
        max_discount: p.maxDiscount || null,
        active: p.active,
        description: p.description || null,
      }));

      await Promise.all([
        catRows.length > 0 ? supabase.from('categories').upsert(catRows, { onConflict: 'id' }) : Promise.resolve(),
        menuRows.length > 0 ? supabase.from('menu_items').upsert(menuRows, { onConflict: 'id' }) : Promise.resolve(),
        tableRows.length > 0 ? supabase.from('tables').upsert(tableRows, { onConflict: 'id' }) : Promise.resolve(),
        promoRows.length > 0 ? supabase.from('promos').upsert(promoRows, { onConflict: 'code' }) : Promise.resolve(),
        state.orders.length > 0
          ? supabase.from('orders').upsert(state.orders.map(orderToDbRow), { onConflict: 'id' })
          : Promise.resolve(),
        supabase.from('settings').upsert(
          {
            id: 'current_settings',
            data: state.settings,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'id' }
        ),
      ]);

      this.broadcast('FULL_STATE_SYNC', state);

      return { success: true, message: 'อัปโหลดข้อมูลทั้งหมดขึ้นสู่ Supabase สำเร็จแล้ว! 🚀' };
    } catch (err: any) {
      console.error('Failed to push all data to Supabase:', err);
      return { success: false, message: `เกิดข้อผิดพลาด: ${err?.message || err}` };
    }
  }
}

export const realtimeManager = new RealtimeSyncManager();
