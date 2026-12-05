const SESSION_KEY = 'pending_registration_credentials_pdf';

export function saveRegistrationCredentials(credentials) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(credentials));
  } catch { /* ignore */ }
}

export function getPendingRegistrationInvoiceId() {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null')?.invoiceId || null;
  } catch {
    return null;
  }
}

export async function downloadRegistrationCredentialsPdf(invoiceId) {
  let credentials;
  try {
    credentials = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
  } catch {
    return false;
  }
  if (!credentials || credentials.invoiceId !== invoiceId) return false;

  const { jsPDF } = await import('jspdf');
  const pdf = new jsPDF();
  pdf.setProperties({ title: 'SuriRent accountgegevens' });
  pdf.setTextColor(11, 27, 63);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(20);
  pdf.text('SuriRent - accountgegevens', 20, 25);
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(11);

  const rows = [
    ['Portal', credentials.url],
    ['E-mailadres', credentials.email],
    credentials.password
      ? ['Wachtwoord', credentials.password]
      : ['Aanmelden', credentials.loginMethod || 'Google-account'],
    ...(credentials.pin ? [['Persoonlijke PIN', credentials.pin]] : []),
  ];
  let y = 42;
  for (const [label, rawValue] of rows) {
    const value = String(rawValue || '—').replace(/[\r\n]+/g, ' ');
    const lines = pdf.splitTextToSize(value, 170);
    if (y + lines.length * 6 + 12 > 280) {
      pdf.addPage();
      y = 25;
    }
    pdf.setFont('helvetica', 'bold');
    pdf.text(label, 20, y);
    pdf.setFont('helvetica', 'normal');
    pdf.text(lines, 20, y + 6);
    y += 14 + Math.max(0, lines.length - 1) * 6;
  }

  pdf.setFontSize(9);
  pdf.setTextColor(100, 116, 139);
  pdf.text('Bewaar deze gegevens op een veilige plek.', 20, Math.min(y + 8, 285));
  pdf.save('SuriRent-inloggegevens.pdf');
  sessionStorage.removeItem(SESSION_KEY);
  return true;
}
