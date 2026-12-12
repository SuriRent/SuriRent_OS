import { jsPDF } from 'jspdf';
import { fmtMoney, MONTHS_NL } from './api';

export function createRentCheckoutReceipt(data) {
  const pdf = new jsPDF();
  const receiptNumbers = data.receipt_numbers?.length ? data.receipt_numbers : [data.receipt_number].filter(Boolean);
  pdf.setProperties({ title: 'SuriRent betaalbewijs' });
  pdf.setTextColor(7, 29, 66);
  let y = 24;

  const write = (value, { bold = false, size = 11 } = {}) => {
    pdf.setFont('helvetica', bold ? 'bold' : 'normal');
    pdf.setFontSize(size);
    const lines = pdf.splitTextToSize(String(value), 170);
    for (const line of lines) {
      if (y > 278) {
        pdf.addPage();
        y = 24;
      }
      pdf.text(line, 20, y);
      y += size >= 16 ? 9 : 6;
    }
  };

  write('Betaalbewijs', { bold: true, size: 20 });
  y += 3;
  write(`Verhuurder: ${data.company_name}`);
  write(`Betaald bedrag: ${fmtMoney(data.amount, data.currency)}`, { bold: true });
  write(`${receiptNumbers.length > 1 ? 'Bonnummers' : 'Bonnummer'}: ${receiptNumbers.join(', ') || 'niet beschikbaar'}`);
  if (data.paid_at) write(`Betaald op: ${new Date(data.paid_at).toLocaleString('nl-NL')}`);
  if (data.kind === 'restschuld') write('Betaling voor restschuld');
  if (data.invoices?.length) {
    y += 5;
    write('Betaalde facturen', { bold: true });
    data.invoices.forEach((invoice) => {
      const month = MONTHS_NL[invoice.period_month - 1];
      const period = [month, invoice.period_year].filter(Boolean).join(' ');
      write(`${invoice.invoice_number}${period ? ` - ${period}` : ''}`);
    });
  }
  if (data.installments?.length) {
    y += 5;
    write('Betaalde termijnen', { bold: true });
    data.installments.forEach((item) => {
      write(`Termijn ${item.sequence} - vervaldatum ${item.due_date} - ${fmtMoney(item.amount, data.currency)}`);
    });
  }
  return pdf;
}
