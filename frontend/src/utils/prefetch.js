const prefetched = new Set();

const safeImport = (key, loader) => {
  if (prefetched.has(key)) return;
  prefetched.add(key);
  try {
    Promise.resolve(loader()).catch(() => {
      prefetched.delete(key);
    });
  } catch {
    prefetched.delete(key);
  }
};

export const prefetchRoute = (path) => {
  if (!path) return;
  if (path.startsWith('/dashboard')) {
    safeImport('route:/dashboard', () => import('../pages/HomeDashboard'));
  } else if (path.startsWith('/find') || path.startsWith('/connect')) {
    safeImport('route:/find', () => import('../pages/FindProfile'));
  } else if (path.startsWith('/connections')) {
    safeImport('route:/connections', () => import('../pages/ConnectedProfiles'));
  } else if (path.startsWith('/settings')) {
    safeImport('route:/settings', () => import('../pages/Settings'));
  } else if (path.startsWith('/chat')) {
    safeImport('route:/chat', () => import('../pages/Chat'));
  }
};

export const prefetchGameUi = () => {
  safeImport('chunk:GameSelectorPanel', () => import('../components/games/GameSelectorPanel'));
  safeImport('chunk:GameContainer', () => import('../components/games/GameContainer'));
  safeImport('chunk:RewardsInventoryModal', () => import('../components/games/RewardsInventoryModal'));
};

export const prefetchGiftDrawer = () => {
  safeImport('chunk:GiftDrawer', () => import('../components/games/GiftDrawer'));
};
