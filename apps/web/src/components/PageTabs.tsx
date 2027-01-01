import { routeHash, type Route } from '../route';

const PAGES: { page: Route['page']; label: string; href: string }[] = [
  { page: 'home', label: 'Home', href: routeHash({ page: 'home' }) },
  { page: 'dashboard', label: 'Dashboard', href: routeHash({ page: 'dashboard' }) },
  {
    page: 'liquidations',
    label: 'Liquidations',
    href: routeHash({ page: 'liquidations', tab: 'overview' }),
  },
  { page: 'performance', label: 'Performance', href: routeHash({ page: 'performance' }) },
  { page: 'live', label: 'Live', href: routeHash({ page: 'live' }) },
  { page: 'demo', label: 'Demo', href: routeHash({ page: 'demo' }) },
  { page: 'terminal', label: 'Terminal', href: routeHash({ page: 'terminal' }) },
  { page: 'media', label: 'Media', href: routeHash({ page: 'media' }) },
];

/** The pages of the dashboard in the top bar. */
export function PageTabs({ page }: { page: Route['page'] }) {
  return (
    <nav className="tabs page-tabs" aria-label="Page">
      {PAGES.map((p) => (
        <a
          key={p.page}
          href={p.href}
          className={`tab ${p.page === page ? 'tab-active' : ''}`}
          aria-current={p.page === page ? 'page' : undefined}
        >
          {p.label}
        </a>
      ))}
    </nav>
  );
}
