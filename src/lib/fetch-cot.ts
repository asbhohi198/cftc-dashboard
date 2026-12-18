import JSZip from "jszip";
import {
  CITRecord,
  COTRecord,
  ReportType,
  getCITUrl,
  getCFTCUrl,
  getYearsToFetch,
  parseCITRow,
  parseRow,
  parseTFFRow,
} from "@/lib/cftc";

const CACHE_DURATION = 60 * 60 * 1000; // 1 hour, so a Wednesday or Friday release is picked up the same evening

const cotCache = new Map<string, { data: COTRecord[]; timestamp: number }>();
const citCache = new Map<string, { data: CITRecord[]; timestamp: number }>();

// Latest publication files. CFTC overwrites these on each release
// (Wednesday evening for Monday positions, Friday evening for Wednesday positions).
// The annual zips are the historical record and already contain every prior release.
const CURRENT_RELEASE_URL: Record<"disagg" | "tff", string> = {
  disagg: "https://www.cftc.gov/dea/newcot/c_disagg.txt",
  tff: "https://www.cftc.gov/dea/newcot/FinFutWk.txt",
};
const CURRENT_CIT_URL = "https://www.cftc.gov/dea/newcot/deacit.txt";

export function clearCOTFetchCache() {
  cotCache.clear();
  citCache.clear();
}

function isHeaderLine(line: string): boolean {
  return line.includes("Market_and_Exchange_Names") || line.includes("Report_Date_as_YYYY-MM-DD");
}

function lineMatchesContract(line: string, contractCode: string, reportType: "disagg" | "tff" | "cit"): boolean {
  if (reportType === "tff") {
    return line.includes(`,${contractCode},`) || line.includes(`,${contractCode} ,`);
  }
  return line.includes(`"${contractCode}"`);
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { "Accept-Encoding": "gzip, deflate" },
    });
    if (!response.ok) {
      console.error(`Failed to fetch ${url}: ${response.status}`);
      return null;
    }
    return await response.text();
  } catch (error) {
    console.error(`Error fetching ${url}:`, error);
    return null;
  }
}

async function fetchZipText(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { "Accept-Encoding": "gzip, deflate" },
    });
    if (!response.ok) {
      console.error(`Failed to fetch ${url}: ${response.status}`);
      return null;
    }
    const zip = await JSZip.loadAsync(await response.arrayBuffer());
    const txtFile = Object.keys(zip.files).find((name) => name.endsWith(".txt"));
    if (!txtFile) {
      console.error(`No txt file found in ${url}`);
      return null;
    }
    return await zip.files[txtFile].async("string");
  } catch (error) {
    console.error(`Error fetching ${url}:`, error);
    return null;
  }
}

function parseCotText(content: string, contractCode: string, reportType: "disagg" | "tff"): COTRecord[] {
  const records: COTRecord[] = [];
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line || isHeaderLine(line)) continue;
    if (!lineMatchesContract(line, contractCode, reportType)) continue;
    const record = reportType === "tff" ? parseTFFRow(line) : parseRow(line);
    if (record?.date) records.push(record);
  }
  return records;
}

function parseCitText(content: string, contractCode: string): CITRecord[] {
  const records: CITRecord[] = [];
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line || isHeaderLine(line)) continue;
    if (!lineMatchesContract(line, contractCode, "cit")) continue;
    const record = parseCITRow(line);
    if (record?.date) records.push(record);
  }
  return records;
}

function mergeByDate<T extends { date: string }>(history: T[], latest: T[]): T[] {
  const byDate = new Map<string, T>();
  for (const record of history) byDate.set(record.date, record);
  // Current release wins when the same as-of date was revised
  for (const record of latest) byDate.set(record.date, record);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function fetchCOTHistory(
  contractCode: string,
  reportType: Exclude<ReportType, "matif">,
  options?: { refresh?: boolean; startYear?: number }
): Promise<COTRecord[]> {
  const startYear = options?.startYear ?? 2010;
  const cacheKey = `${reportType}_${contractCode}_${startYear}`;
  if (!options?.refresh) {
    const cached = cotCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
      return cached.data;
    }
  }

  const years = getYearsToFetch().filter((year) => year >= startYear);
  const history: COTRecord[] = [];
  const batchSize = 4;
  for (let i = 0; i < years.length; i += batchSize) {
    const batch = years.slice(i, i + batchSize);
    const texts = await Promise.all(batch.map((year) => fetchZipText(getCFTCUrl(year, reportType))));
    for (const text of texts) {
      if (text) history.push(...parseCotText(text, contractCode, reportType));
    }
  }

  const currentText = await fetchText(CURRENT_RELEASE_URL[reportType]);
  const latest = currentText ? parseCotText(currentText, contractCode, reportType) : [];
  const data = mergeByDate(history, latest);
  cotCache.set(cacheKey, { data, timestamp: Date.now() });
  return data;
}

export async function fetchCITHistory(contractCode: string, refresh = false): Promise<CITRecord[]> {
  const cacheKey = `cit_${contractCode}`;
  if (!refresh) {
    const cached = citCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
      return cached.data;
    }
  }

  const currentYear = new Date().getFullYear();
  const years: number[] = [];
  for (let year = 2006; year <= currentYear; year++) years.push(year);

  const history: CITRecord[] = [];
  const batchSize = 4;
  for (let i = 0; i < years.length; i += batchSize) {
    const batch = years.slice(i, i + batchSize);
    const texts = await Promise.all(batch.map((year) => fetchZipText(getCITUrl(year))));
    for (const text of texts) {
      if (text) history.push(...parseCitText(text, contractCode));
    }
  }

  const currentText = await fetchText(CURRENT_CIT_URL);
  const latest = currentText ? parseCitText(currentText, contractCode) : [];
  const data = mergeByDate(history, latest);
  citCache.set(cacheKey, { data, timestamp: Date.now() });
  return data;
}
