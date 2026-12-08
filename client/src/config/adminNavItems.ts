/**
 * Admin Navigation Configuration
 * Single source of truth for admin sidebar and mobile menu
 * Used by: AdminSidebar.tsx (sections), AdminLayout.tsx (flattened)
 */

import {
  LayoutDashboard,
  BookOpen,
  Layers,
  Tag,
  Image,
  Ticket,
  ShoppingCart,
  CreditCard,
  Gift,
  Settings,
  Upload,
  Wallet,
  History,
  Trophy,
  BarChart3,
  FileSpreadsheet,
  Activity,
  UserSearch,
  ImagePlus,
  Users,
  FlaskConical,
} from "lucide-react";

export interface NavItem {
  label: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: number;
}

export interface NavSection {
  title: string;
  items: NavItem[];
}

/**
 * Admin menu organized by sections (for sidebar)
 * Mobile layout flattens this structure
 */
export const adminNavSections: NavSection[] = [
  {
    title: "Main",
    items: [
      {
        label: "Dashboard",
        href: "/admin",
        icon: LayoutDashboard,
      },
      {
        label: "Analytics",
        href: "/admin/analytics",
        icon: BarChart3,
      },
      {
        label: "Author Analysis",
        href: "/admin/author-analytics",
        icon: BarChart3,
      },
      {
        label: "บัญชีรับเงินนักเขียน",
        href: "/admin/author-bank-profile",
        icon: Wallet,
      },
      {
        label: "ตรวจสอบยอดจ่ายนักเขียน",
        href: "/admin/author-payouts",
        icon: Wallet,
      },
      {
        label: "จัดการนักเขียน",
        href: "/admin/author-registrations",
        icon: Users,
      },
      {
        label: "Users",
        href: "/admin/users",
        icon: Users,
      },
    ],
  },
  {
    title: "Sales",
    items: [
      {
        label: "Orders",
        href: "/admin/orders",
        icon: ShoppingCart,
      },
      {
        label: "Payments",
        href: "/admin/payments",
        icon: CreditCard,
      },
      {
        label: "Wallet Top-ups",
        href: "/admin/wallet-topups",
        icon: Wallet,
      },
      {
        label: "Top-up Logs",
        href: "/admin/topup-logs",
        icon: History,
      },
    ],
  },
  {
    title: "Content",
    items: [
      {
        label: "Novels",
        href: "/admin/novels",
        icon: BookOpen,
      },
      {
        label: "Episodes",
        href: "/admin/episodes",
        icon: Layers,
      },
      {
        label: "Import Episodes",
        href: "/admin/import-episodes",
        icon: FileSpreadsheet,
      },
      {
        label: "Hybrid Content Health",
        href: "/admin/hybrid-health",
        icon: Activity,
      },
      {
        label: "NQA",
        href: "/admin/nqa",
        icon: FlaskConical,
      },
      {
        label: "Categories",
        href: "/admin/categories",
        icon: Tag,
      },
      {
        label: "Bulk Upload",
        href: "/admin/bulk-upload",
        icon: Upload,
      },
    ],
  },
  {
    title: "Marketing",
    items: [
      {
        label: "Coupons",
        href: "/admin/coupons",
        icon: Ticket,
      },
      {
        label: "Banners",
        href: "/admin/banners",
        icon: Image,
      },
      {
        label: "Sports Votes",
        href: "/admin/sports-votes",
        icon: Trophy,
      },
    ],
  },
  {
    title: "System",
    items: [
      {
        label: "Entitlements",
        href: "/admin/entitlements",
        icon: Gift,
      },
      {
        label: "Gift / Wallet Adjustment",
        href: "/admin/gift-wallet-adjustment",
        icon: Wallet,
      },
      {
        label: "Entitlement Lookup",
        href: "/admin/entitlement-lookup",
        icon: UserSearch,
      },
      {
        label: "Media Migration",
        href: "/admin/media-migration",
        icon: ImagePlus,
      },
      {
        label: "Package Split Migration",
        href: "/admin/package-split-migration",
        icon: Layers,
      },
      {
        label: "Settings",
        href: "/admin/settings",
        icon: Settings,
      },
    ],
  },
];

/**
 * Flatten sections into single array for mobile menu
 * Used by AdminLayout for responsive mobile navigation
 */
export function getAdminNavItemsFlat(): NavItem[] {
  return adminNavSections.flatMap(section => section.items);
}

/** Catalog routes an author account may open. Platform routes stay off this list. */
export const AUTHOR_CATALOG_HREFS = [
  "/admin/novels",
  "/admin/episodes",
  "/admin/import-episodes",
  "/admin/bulk-upload",
  "/admin/author-analytics",
  "/admin/author-bank-profile",
] as const;

export function isAuthorCatalogRoute(location: string): boolean {
  return AUTHOR_CATALOG_HREFS.some(
    (href) => location === href || location.startsWith(`${href}/`)
  );
}

export function authorCatalogNavSections(): NavSection[] {
  const allowed = new Set<string>(AUTHOR_CATALOG_HREFS);
  return [
    {
      title: "Author",
      items: getAdminNavItemsFlat().filter((item) => allowed.has(item.href)),
    },
  ];
}

export function isAdminRouteActive(location: string, href: string): boolean {
  return href === "/admin"
    ? location === "/admin"
    : location === href || location.startsWith(`${href}/`);
}

export function getAdminRouteTitle(location: string): string {
  return (
    getAdminNavItemsFlat().find(item => isAdminRouteActive(location, item.href))
      ?.label ?? "Admin"
  );
}
