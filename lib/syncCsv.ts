export type DoneRow = { tracking: string; operator: string | null };

export async function fetchCSV(url: string): Promise<string> {
  const res = await fetch(url, { cache: 'no-store', redirect: 'follow' });
  if (!res.ok) throw new Error('Fetch CSV failed: HTTP ' + res.status);
  return await res.text();
}

// Parse CSV chuẩn: hỗ trợ ô có dấu ngoặc kép, dấu phẩy và xuống dòng bên trong ô
function parseCSVText(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell); cell = '';
    } else if (ch === '\n') {
      row.push(cell); cell = '';
      rows.push(row); row = [];
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

export function parseTrackingCSV(csv: string): DoneRow[] {
  const text = csv.replace(/^\uFEFF/, '');
  if (text.startsWith('ERROR')) {
    throw new Error('Apps Script báo lỗi: ' + text.substring(0, 200));
  }

  const table = parseCSVText(text).filter(r => r.some(c => c.trim() !== ''));
  if (table.length < 2) return [];

  const headers = table[0].map(h => h.trim().toLowerCase());
  const idxTracking = headers.findIndex(h => h.includes('tracking'));
  const idxOperator = headers.findIndex(h => h.includes('operator'));
  if (idxTracking < 0) {
    throw new Error('Header CSV thiếu cột Tracking. Header: ' + headers.join(' | '));
  }

  return table
    .slice(1)
    .map(c => ({
      tracking: (c[idxTracking] || '').trim().toUpperCase(),
      operator: idxOperator >= 0 ? (c[idxOperator] || '').trim() || null : null,
    }))
    .filter(r => r.tracking);
}

// Gộp nhiều nguồn: nguồn đứng sau ghi đè nguồn đứng trước nếu trùng tracking
export function mergeRows(...sources: DoneRow[][]): DoneRow[] {
  const map = new Map<string, DoneRow>();
  for (const src of sources) for (const r of src) map.set(r.tracking, r);
  return Array.from(map.values());
}
