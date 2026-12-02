import React, { useState, useMemo, lazy, Suspense } from 'react';
import { motion, AnimatePresence, MotionConfig } from 'motion/react';
import { RestaurantProvider, useRestaurant } from './context/RestaurantContext';
import { Navbar } from './components/customer/Navbar';
import { HeroBanner } from './components/customer/HeroBanner';
import { CategoryBar } from './components/customer/CategoryBar';
import { MenuGrid } from './components/customer/MenuGrid';
import { Toast } from './components/common/Toast';
import { Sparkles, ArrowRight } from 'lucide-react';

// Lazy-load conditional Customer Modals so initial JS bundle & DOM are ultra-lightweight
const DishDetailModal = lazy(() =>
  import('./components/customer/DishDetailModal').then((m) => ({ default: m.DishDetailModal }))
);
const CustomDishModal = lazy(() =>
  import('./components/customer/CustomDishModal').then((m) => ({ default: m.CustomDishModal }))
);
const TableScannerModal = lazy(() =>
  import('./components/customer/TableScannerModal').then((m) => ({ default: m.TableScannerModal }))
);
const CartDrawer = lazy(() =>
  import('./components/customer/CartDrawer').then((m) => ({ default: m.CartDrawer }))
);
const CheckoutModal = lazy(() =>
  import('./components/customer/CheckoutModal').then((m) => ({ default: m.CheckoutModal }))
);
const OrderTrackerModal = lazy(() =>
  import('./components/customer/OrderTrackerModal').then((m) => ({ default: m.OrderTrackerModal }))
);
const MapPickerModal = lazy(() =>
  import('./components/customer/MapPickerModal').then((m) => ({ default: m.MapPickerModal }))
);

// Lazy-load Admin Backoffice & Admin Modals (never downloaded by customers)
const AdminHeader = lazy(() =>
  import('./components/admin/AdminHeader').then((m) => ({ default: m.AdminHeader }))
);
const AdminNav = lazy(() =>
  import('./components/admin/AdminNav').then((m) => ({ default: m.AdminNav }))
);
const KdsOrdersView = lazy(() =>
  import('./components/admin/KdsOrdersView').then((m) => ({ default: m.KdsOrdersView }))
);
const DashboardView = lazy(() =>
  import('./components/admin/DashboardView').then((m) => ({ default: m.DashboardView }))
);
const MenuManagerView = lazy(() =>
  import('./components/admin/MenuManagerView').then((m) => ({ default: m.MenuManagerView }))
);
const TableManagerView = lazy(() =>
  import('./components/admin/TableManagerView').then((m) => ({ default: m.TableManagerView }))
);
const PromoManagerView = lazy(() =>
  import('./components/admin/PromoManagerView').then((m) => ({ default: m.PromoManagerView }))
);
const SettingsView = lazy(() =>
  import('./components/admin/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const HeroBannerCustomizerModal = lazy(() =>
  import('./components/admin/HeroBannerCustomizerModal').then((m) => ({ default: m.HeroBannerCustomizerModal }))
);
const AdminAuthModal = lazy(() =>
  import('./components/admin/AdminAuthModal').then((m) => ({ default: m.AdminAuthModal }))
);
const DatabaseSyncModal = lazy(() =>
  import('./components/admin/DatabaseSyncModal').then((m) => ({ default: m.DatabaseSyncModal }))
);

const AdminLoadingFallback: React.FC = () => (
  <div className="min-h-[40vh] flex items-center justify-center">
    <div className="w-8 h-8 border-2 border-[#FF5C00] border-t-transparent rounded-full animate-spin" />
  </div>
);

const CustomerStorefront: React.FC = () => {
  const {
    menuItems,
    categories,
    selectedDishForModal,
    setSelectedDishForModal,
    isCustomDishModalOpen,
    isTableScannerModalOpen,
    isCartDrawerOpen,
    isCheckoutModalOpen,
    isOrderTrackerOpen,
    isMapPickerOpen,
    cartItemCount,
    cartTotal,
    setIsCartDrawerOpen,
  } = useRestaurant();

  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState('all');
  const [selectedCategory, setSelectedCategory] = useState('all');

  // Memoize filtered items to avoid unnecessary array work on unrelated renders
  const filteredMenuItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return menuItems.filter((item) => {
      if (selectedCategory !== 'all' && item.category !== selectedCategory) {
        return false;
      }
      if (q) {
        const matchName = item.name.toLowerCase().includes(q);
        const matchEn = item.nameEn.toLowerCase().includes(q);
        const matchDesc = item.description.toLowerCase().includes(q);
        if (!matchName && !matchEn && !matchDesc) return false;
      }
      if (activeFilter === 'chef' && !item.isChefSpecial) return false;
      if (activeFilter === 'popular' && !item.isPopular) return false;
      if (activeFilter === 'spicy' && (!item.isSpicy || item.isSpicy < 1)) return false;
      if (activeFilter === 'vegetarian' && !item.isVegetarian) return false;
      return true;
    });
  }, [menuItems, selectedCategory, searchQuery, activeFilter]);

  const activeCategoryName = useMemo(() => {
    if (selectedCategory === 'all') return 'เมนูทั้งหมด (All Menus)';
    const cat = categories.find((c) => c.id === selectedCategory);
    return `หมวดหมู่: ${cat?.name || selectedCategory}`;
  }, [categories, selectedCategory]);

  return (
    <div className="min-h-screen bg-[#0A0A0B] text-white flex flex-col selection:bg-[#FF5C00] selection:text-white max-w-full overflow-x-hidden">
      {/* Customer Header */}
      <Navbar searchQuery={searchQuery} setSearchQuery={setSearchQuery} />

      {/* Main Container */}
      <main className="flex-1 max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 w-full max-w-full">
        {/* Promotional Hero Banner & Search Filter Bar */}
        <HeroBanner
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          activeFilter={activeFilter}
          setActiveFilter={setActiveFilter}
        />

        {/* Sticky Category Bar */}
        <CategoryBar
          selectedCategory={selectedCategory}
          onSelectCategory={setSelectedCategory}
        />

        {/* Section Heading */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h2 className="font-display font-black text-xl sm:text-2xl text-white tracking-tight uppercase">
              {activeCategoryName}
            </h2>
            <p className="text-xs text-stone-400 mt-0.5 font-medium">
              พบ {filteredMenuItems.length} รายการอาหารพร้อมเสิร์ฟ
            </p>
          </div>
        </div>

        {/* Menu Cards Grid */}
        <MenuGrid
          items={filteredMenuItems}
          onSelectDish={setSelectedDishForModal}
        />
      </main>

      {/* Floating Bottom Quick-Action Bar for Mobile & Desktop */}
      <AnimatePresence>
        {cartItemCount > 0 && (
          <motion.div
            id="floating-cart-bar"
            initial={{ y: 60, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 60, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="fixed bottom-6 left-4 right-4 sm:left-auto sm:right-6 sm:max-w-md z-40"
          >
            <button
              onClick={() => setIsCartDrawerOpen(true)}
              className="w-full flex items-center justify-between p-4 rounded-2xl bg-[#FF5C00] hover:bg-[#FF7729] text-white font-bold shadow-2xl shadow-[#FF5C00]/30 hover:scale-[1.02] active:scale-[0.98] transition-transform cursor-pointer border border-white/20"
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-[#0A0A0B] text-[#FF5C00] flex items-center justify-center font-mono font-black text-sm border border-white/10">
                  {cartItemCount}
                </div>
                <div className="text-left">
                  <div className="text-sm font-display font-black leading-tight uppercase tracking-wider">ดูรายการในตะกร้า</div>
                  <div className="text-[11px] text-white/80 font-medium">กดเพื่อเลือกชำระเงิน</div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-xl font-black font-mono tracking-tight">฿{cartTotal.toLocaleString()}</span>
                <ArrowRight className="w-5 h-5" />
              </div>
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Lazily-mounted Customer Modals (only loaded & mounted when opened) */}
      <Suspense fallback={null}>
        {selectedDishForModal && (
          <DishDetailModal
            dish={selectedDishForModal}
            onClose={() => setSelectedDishForModal(null)}
          />
        )}
        {isCustomDishModalOpen && <CustomDishModal />}
        {isTableScannerModalOpen && <TableScannerModal />}
        {isCartDrawerOpen && <CartDrawer />}
        {isCheckoutModalOpen && <CheckoutModal />}
        {isOrderTrackerOpen && <OrderTrackerModal />}
        {isMapPickerOpen && <MapPickerModal />}
      </Suspense>

      {/* Footer */}
      <footer className="bg-[#111112] border-t border-white/10 py-10 mt-16 text-center text-xs text-stone-400 space-y-2">
        <div className="flex items-center justify-center gap-2 text-white font-display font-black uppercase tracking-wider">
          <Sparkles className="w-4 h-4 text-[#FF5C00]" />
          <span>AroiBistro Premium Food & Dining System</span>
        </div>
        <p className="font-medium">รสชาติไทยร่วมสมัย คัดสรรวัตถุดิบพรีเมียม สดใหม่ทุกจาน</p>
        <p className="text-[11px] text-stone-500 font-mono">© 2026 AroiBistro All Rights Reserved.</p>
      </footer>
    </div>
  );
};

const AdminBackoffice: React.FC = () => {
  const { adminActiveTab } = useRestaurant();

  return (
    <div className="min-h-screen bg-[#0A0A0B] text-white flex flex-col selection:bg-[#FF5C00] selection:text-white max-w-full overflow-x-hidden">
      <Suspense fallback={<AdminLoadingFallback />}>
        <AdminHeader />
        <AdminNav />

        <main className="flex-1 max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 w-full max-w-full pt-4 sm:pt-8">
          <Suspense fallback={<AdminLoadingFallback />}>
            {adminActiveTab === 'orders' && <KdsOrdersView />}
            {adminActiveTab === 'dashboard' && <DashboardView />}
            {adminActiveTab === 'menu' && <MenuManagerView />}
            {adminActiveTab === 'tables' && <TableManagerView />}
            {adminActiveTab === 'promos' && <PromoManagerView />}
            {adminActiveTab === 'settings' && <SettingsView />}
          </Suspense>
        </main>
      </Suspense>
    </div>
  );
};

const GlobalModals: React.FC = () => {
  const {
    isHeroCustomizerOpen,
    isAdminAuthModalOpen,
    isDatabaseModalOpen,
    setIsDatabaseModalOpen,
  } = useRestaurant();

  return (
    <Suspense fallback={null}>
      {isHeroCustomizerOpen && <HeroBannerCustomizerModal />}
      {isAdminAuthModalOpen && <AdminAuthModal />}
      {isDatabaseModalOpen && (
        <DatabaseSyncModal
          isOpen={isDatabaseModalOpen}
          onClose={() => setIsDatabaseModalOpen(false)}
        />
      )}
    </Suspense>
  );
};

const MainAppContent: React.FC = () => {
  const { isAdminMode } = useRestaurant();

  return isAdminMode ? <AdminBackoffice /> : <CustomerStorefront />;
};

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
      <RestaurantProvider>
        <MainAppContent />
        <GlobalModals />
        <Toast />
      </RestaurantProvider>
    </MotionConfig>
  );
}
