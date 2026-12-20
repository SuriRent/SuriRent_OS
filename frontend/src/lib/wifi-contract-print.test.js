import { loadContractPdf } from './contract-pdf';
import { printWifiDocument } from './wifi-printer';
import { printWifiContract } from './wifi-contract-print';

jest.mock('./contract-pdf', () => ({ loadContractPdf: jest.fn() }));
jest.mock('./wifi-printer', () => ({ printWifiDocument: jest.fn() }));

afterEach(() => jest.restoreAllMocks());

test('renders every PDF page in order and sends one A4 document to the selected printer', async () => {
  const render = jest.fn(() => ({ promise: Promise.resolve() }));
  const getPage = jest.fn(async () => ({ getViewport: () => ({ width: 900, height: 1200 }), render }));
  const destroy = jest.fn();
  loadContractPdf.mockResolvedValue({ promise: Promise.resolve({ numPages: 2, getPage }), destroy });
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({});
  jest.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,aGVsbG8=');
  printWifiDocument.mockResolvedValue();
  await printWifiContract(new ArrayBuffer(8), 'A4');
  expect(getPage.mock.calls).toEqual([[1], [2]]);
  expect(printWifiDocument).toHaveBeenCalledWith(['data:image/png;base64,aGVsbG8=', 'data:image/png;base64,aGVsbG8='], 'A4');
  expect(destroy).toHaveBeenCalled();
});

test('rejects oversized documents without sending them to Windows', async () => {
  printWifiDocument.mockClear();
  const destroy = jest.fn();
  loadContractPdf.mockResolvedValue({ promise: Promise.resolve({ numPages: 31 }), destroy });
  await expect(printWifiContract(new ArrayBuffer(8))).rejects.toThrow('30 pagina');
  expect(printWifiDocument).not.toHaveBeenCalled();
  expect(destroy).toHaveBeenCalled();
});
