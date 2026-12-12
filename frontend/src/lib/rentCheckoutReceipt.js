import { jsPDF } from 'jspdf';
import { fmtMoney, MONTHS_NL } from './api';

const COLORS = {
  navy: [9, 27, 55], navyLight: [15, 44, 80], dark: [13, 36, 67],
  muted: [105, 121, 142], border: [229, 234, 240], panel: [247, 249, 252],
  orange: [255, 112, 22], green: [14, 127, 91], greenPale: [231, 248, 239],
  white: [255, 255, 255],
};

export function createRentCheckoutReceipt(data) {
  if (data.status !== 'paid') throw new Error('Alleen een bevestigde betaling heeft een betaalbewijs.');
  const pdf = new jsPDF();
  const receiptNumbers = data.receipt_numbers?.length ? data.receipt_numbers : [data.receipt_number].filter(Boolean);
  const details = data.receipt_details || {};
  const colors = COLORS;
  pdf.setProperties({ title: 'SuriRent betaalbewijs' });

  const font = (size, color, bold = false) => {
    pdf.setFont('helvetica', bold ? 'bold' : 'normal');
    pdf.setFontSize(size);
    pdf.setTextColor(...color);
  };
  const text = (value, x, y, size = 10, color = colors.dark, bold = false, options) => {
    font(size, color, bold);
    pdf.text(String(value), x, y, options);
  };
  const box = (x, y, width, height, radius, fill, border) => {
    pdf.setFillColor(...fill);
    if (border) { pdf.setDrawColor(...border); pdf.setLineWidth(0.25); }
    pdf.roundedRect(x, y, width, height, radius, radius, border ? 'FD' : 'F');
  };
  const rule = (x1, y1, x2, y2) => {
    pdf.setDrawColor(...colors.border);
    pdf.setLineWidth(0.25);
    pdf.line(x1, y1, x2, y2);
  };
  const wrap = (value, width, size = 10, bold = false) => {
    font(size, colors.dark, bold);
    return pdf.splitTextToSize(String(value), width);
  };
  const label = (value, x, y) => text(value.toUpperCase(), x, y, 7.3, colors.muted, true);

  pdf.setFillColor(...colors.navy);
  pdf.rect(0, 0, 210, 76, 'F');
  pdf.setFillColor(...colors.navyLight);
  pdf.circle(210, -30, 95, 'F');
  pdf.setFillColor(...colors.orange);
  pdf.rect(0, 0, 2.5, 76, 'F');
  box(15, 11, 14, 14, 3.2, colors.white);
  pdf.setDrawColor(...colors.orange);
  pdf.setLineWidth(1.2);
  pdf.line(18, 18, 22, 14.5);
  pdf.line(22, 14.5, 26, 18);
  pdf.line(19, 17.5, 19, 22);
  pdf.line(19, 22, 25, 22);
  pdf.line(25, 22, 25, 17.5);
  text('SURIRENT', 33, 17.5, 11, colors.white, true);
  text('Huuradministratie', 33, 22.8, 8, [178, 195, 216]);
  text('BETAALBEWIJS', 195, 17, 8, [194, 207, 224], true, { align: 'right' });
  text('Uw betaling is ontvangen.', 15, 42, 21, colors.white, true);
  text('Hieronder vindt u de details van uw betaling.', 15, 49.5, 9, [194, 207, 224]);

  box(15, 59, 180, 34, 4, [225, 231, 238]);
  box(15, 58, 180, 34, 4, colors.white, colors.border);
  pdf.setFillColor(...colors.orange);
  pdf.roundedRect(15, 58, 2, 34, 0.8, 0.8, 'F');
  label('Totaal betaald', 22, 68);
  const amount = fmtMoney(data.amount, data.currency);
  let amountSize = 23;
  font(amountSize, colors.dark, true);
  while (pdf.getTextWidth(amount) > 110 && amountSize > 6) {
    amountSize -= 1;
    font(amountSize, colors.dark, true);
  }
  text(amount, 22, 81, amountSize, colors.dark, true);
  box(147, 66, 39, 9, 4.5, colors.greenPale);
  text('BETALING GESLAAGD', 166.5, 71.8, 7, colors.green, true, { align: 'center' });
  if (data.paid_at) {
    const paidAt = new Date(data.paid_at);
    if (!Number.isNaN(paidAt.getTime())) {
      text(paidAt.toLocaleString('nl-NL'), 185, 83, 8, colors.muted, false, { align: 'right' });
    }
  }

  let y = 106;
  const ensure = (height) => {
    if (y + height > 275) {
      pdf.addPage();
      y = 20;
    }
  };
  const heading = (value) => {
    ensure(15);
    text(value, 15, y, 13, colors.dark, true);
    y += 9;
  };
  const field = (title, value) => {
    if (!value) return;
    const lines = wrap(value, 176, 10, true);
    ensure(12);
    label(title, 15, y);
    y += 6;
    for (const line of lines) {
      ensure(6);
      text(line, 15, y, 10, colors.dark, true);
      y += 5.5;
    }
    y += 3;
  };
  const fieldPair = (left, right) => {
    if (!left[1] && !right[1]) return;
    const leftLines = left[1] ? wrap(left[1], 82, 10, true) : [];
    const rightLines = right[1] ? wrap(right[1], 82, 10, true) : [];
    const lineCount = Math.max(leftLines.length, rightLines.length);
    if (lineCount > 20) {
      field(...left);
      field(...right);
      return;
    }
    ensure(9 + lineCount * 5.5);
    if (leftLines.length) label(left[0], 15, y);
    if (rightLines.length) label(right[0], 109, y);
    y += 6;
    leftLines.forEach((line, index) => text(line, 15, y + index * 5.5, 10, colors.dark, true));
    rightLines.forEach((line, index) => text(line, 109, y + index * 5.5, 10, colors.dark, true));
    y += lineCount * 5.5 + 3;
  };

  heading('Betaling in een oogopslag');
  fieldPair(['Betaald door', details.tenant_name], ['Ontvanger', data.company_name]);
  fieldPair(['Woning', details.apartment_number],
    [receiptNumbers.length > 1 ? 'Bonnummers' : 'Bonnummer', receiptNumbers.join(', ')]);
  fieldPair(['Betaalmethode', details.method], ['', '']);
  if (data.kind === 'restschuld') field('Omschrijving', 'Restschuld na vertrek');
  y += 1;
  ensure(8);
  rule(15, y, 195, y);
  y += 11;

  const rows = data.installments?.length
    ? data.installments.map((item) => ({
      number: `Termijn ${item.sequence}`, period: item.due_date ? `Vervaldatum ${item.due_date}` : '',
      amount: item.amount,
    }))
    : (data.invoices || []).map((invoice) => ({
      number: invoice.invoice_number,
      period: [MONTHS_NL[invoice.period_month - 1], invoice.period_year].filter(Boolean).join(' '),
      amount: invoice.paid_amount,
    }));
  if (rows.length) {
    ensure(28);
    heading(data.installments?.length ? 'Betaalde termijnen' : 'Betaalde facturen');
    box(15, y - 5, 180, 9, 2, colors.panel);
    label(data.installments?.length ? 'Termijn' : 'Factuurnummer', 20, y + 1);
    label(data.installments?.length ? 'Vervaldatum' : 'Huurperiode', 98, y + 1);
    text('BETAALD', 190, y + 1, 7.3, colors.muted, true, { align: 'right' });
    y += 12;
    let missingAmount = false;
    for (const row of rows) {
      const number = wrap(row.number || 'Nummer niet beschikbaar', 73, 10, true);
      const period = wrap(row.period || '', 54, 9);
      const available = typeof row.amount === 'number' && Number.isFinite(row.amount);
      const amountLines = wrap(available ? fmtMoney(row.amount, data.currency) : '-', 44, 10, true);
      if (!available) missingAmount = true;
      const lineCount = Math.max(number.length, period.length, amountLines.length);
      for (let index = 0; index < lineCount; index += 1) {
        ensure(7);
        if (number[index]) text(number[index], 20, y, 10, colors.dark, true);
        if (period[index]) text(period[index], 98, y, 9, colors.muted);
        if (amountLines[index]) text(amountLines[index], 190, y, 10, colors.dark, true, { align: 'right' });
        y += 5.5;
      }
      ensure(5);
      rule(20, y, 190, y);
      y += 7;
    }
    if (missingAmount) {
      ensure(8);
      text(`Het bedrag per ${data.installments?.length ? 'termijn' : 'factuur'} is niet beschikbaar.`, 20, y, 8, colors.muted);
      y += 8;
    }
  }
  ensure(24);
  box(15, y, 180, 20, 4, colors.panel);
  text('Totaal ontvangen', 22, y + 8, 9, colors.dark, true);
  let totalSize = Math.min(amountSize, 15);
  font(totalSize, colors.dark, true);
  while (pdf.getTextWidth(amount) > 110 && totalSize > 6) {
    totalSize -= 1;
    font(totalSize, colors.dark, true);
  }
  text(amount, 188, y + 14, totalSize, colors.dark, true, { align: 'right' });
  y += 30;
  ensure(20);
  text('Heeft u een vraag over deze betaling?', 15, y, 9.5, colors.dark, true);
  y += 6;
  text('Neem contact op met uw verhuurder en vermeld uw betaalbewijsnummer.', 15, y, 8.5, colors.muted);
  return pdf;
}
