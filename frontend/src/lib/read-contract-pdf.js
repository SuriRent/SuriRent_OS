export function readContractPdf(file) {
  if (!file || file.size > 5_000_000) {
    return Promise.reject(new Error('Kies een PDF-contract van maximaal 5 MB.'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('Het contract kon niet worden gelezen.'));
    reader.readAsDataURL(file);
  });
}
