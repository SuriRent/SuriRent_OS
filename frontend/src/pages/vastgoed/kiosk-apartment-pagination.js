export function getKioskApartmentPage(items, page, pageSize) {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const currentPage = Math.min(Math.max(1, page), pageCount);
  const start = (currentPage - 1) * pageSize;

  return {
    items: items.slice(start, start + pageSize),
    pageCount,
    currentPage,
  };
}

export function getKioskSwipePage(page, deltaX, deltaY, pageCount) {
  if (pageCount <= 1 || Math.abs(deltaX) < 50 || Math.abs(deltaX) <= Math.abs(deltaY)) {
    return page;
  }

  const currentPage = Math.min(Math.max(1, page), pageCount);
  return deltaX < 0 ? Math.min(currentPage + 1, pageCount) : Math.max(currentPage - 1, 1);
}
