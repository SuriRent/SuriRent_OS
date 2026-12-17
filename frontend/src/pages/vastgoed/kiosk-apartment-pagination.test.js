import { getKioskApartmentPage, getKioskSwipePage } from './kiosk-apartment-pagination';

describe('getKioskApartmentPage', () => {
  test('returns the requested page of apartments', () => {
    const apartments = Array.from({ length: 13 }, (_, index) => index + 1);

    expect(getKioskApartmentPage(apartments, 2, 6)).toEqual({
      items: [7, 8, 9, 10, 11, 12],
      pageCount: 3,
      currentPage: 2,
    });
  });

  test('keeps two five-column desktop rows on each page', () => {
    const apartments = Array.from({ length: 21 }, (_, index) => index + 1);

    expect(getKioskApartmentPage(apartments, 2, 10)).toEqual({
      items: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      pageCount: 3,
      currentPage: 2,
    });
  });

  test('clamps the page and handles an empty apartment list', () => {
    expect(getKioskApartmentPage([1, 2, 3], 8, 6)).toEqual({
      items: [1, 2, 3],
      pageCount: 1,
      currentPage: 1,
    });
    expect(getKioskApartmentPage([], 1, 6)).toEqual({
      items: [],
      pageCount: 1,
      currentPage: 1,
    });
  });

  test('swipes between pages without treating taps or vertical gestures as page changes', () => {
    expect(getKioskSwipePage(1, -90, 8, 3)).toBe(2);
    expect(getKioskSwipePage(2, 90, 8, 3)).toBe(1);
    expect(getKioskSwipePage(1, 20, 2, 3)).toBe(1);
    expect(getKioskSwipePage(1, -90, 100, 3)).toBe(1);
    expect(getKioskSwipePage(3, -90, 8, 3)).toBe(3);
  });
});
