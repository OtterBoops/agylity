import { useEffect, useState } from 'preact/hooks';

export const useSidebarCollapse = () => {
  const [isCollapsed, setIsCollapsed] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      try {
        return localStorage.getItem('agylity_sidebar_collapsed') === 'true';
      } catch {
        return false;
      }
    }
    return false;
  });

  const toggleCollapse = () => {
    setIsCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('agylity_sidebar_collapsed', String(next));
      } catch {}
      return next;
    });
  };

  const [isWide, setIsWide] = useState(() =>
    typeof window === 'undefined' ? true : window.matchMedia('(min-width: 1280px)').matches
  );
  useEffect(() => {
    const query = window.matchMedia('(min-width: 1280px)');
    const sync = () => setIsWide(query.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  // The rail is forced below xl, so the footer keys off rendered width, not the preference.
  const railActive = isCollapsed || !isWide;

  return { isCollapsed, toggleCollapse, railActive };
};
