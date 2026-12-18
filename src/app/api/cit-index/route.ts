import { NextRequest, NextResponse } from "next/server";
import { CIT_CONTRACTS, CITContractId, CITRecord, COTRecord } from "@/lib/cftc";
import { fetchCITHistory } from "@/lib/fetch-cot";

// In-memory cache
const cache: Map<string, { data: CITRecord[]; timestamp: number }> = new Map();
const disaggCache: Map<string, { data: COTRecord[]; timestamp: number }> = new Map();
const CACHE_DURATION = 60 * 60 * 1000; // 1 hour

async function fetchAllData(contractCode: string): Promise<CITRecord[]> {
  const cacheKey = `cit_${contractCode}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
    return cached.data;
  }

  const allRecords = await fetchCITHistory(contractCode);
  cache.set(cacheKey, { data: allRecords, timestamp: Date.now() });
  return allRecords;
}

// Fetch Disaggregated COT data to get accurate Managed Money positions
async function fetchDisaggregatedData(contractId: CITContractId, baseUrl: string): Promise<COTRecord[]> {
  const cacheKey = `disagg_${contractId}`;
  const cached = disaggCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
    return cached.data;
  }

  try {
    const res = await fetch(`${baseUrl}/api/cot?contract=${contractId}`, {
      cache: "no-store",
    });
    const json = await res.json();

    if (json.success && json.data && Array.isArray(json.data)) {
      disaggCache.set(cacheKey, { data: json.data, timestamp: Date.now() });
      return json.data;
    }
    return [];
  } catch (error) {
    console.error(`Failed to fetch disaggregated data for ${contractId}:`, error);
    return [];
  }
}

export interface CITContractData {
  id: CITContractId;
  name: string;
  // Latest data point
  latestDate: string;
  indexNet: number;
  indexPctOI: number;
  mmNet: number; // Money Manager (Non-Commercial) net position
  mmMinusIndex: number; // MM Net - Index Net (roll pressure indicator)
  change: number; // Week-over-week change
  isChangeSignificant: boolean; // > 2 std dev
  isPctOIExtreme: boolean; // 98th or 2nd percentile
  isPctOIHigh: boolean; // true if 98th, false if 2nd
  recordMax: number;
  recordMin: number;
  pctMax: number; // Current as % of record max
  // Roll position stats
  rollMin: number; // Historical min of (MM - Index)
  rollMax: number; // Historical max of (MM - Index)
  rollZScore: number; // Z-score of current (MM - Index)
  pctOfMin: number; // Current as % of historical min
  // Historical data for charts
  historicalData: {
    date: string;
    indexNet: number;
    indexPctOI: number;
    mmNet: number;
    mmMinusIndex: number;
  }[];
}

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const sector = searchParams.get("sector") || "ags";

  // CIT only available for ags
  if (sector !== "ags") {
    return NextResponse.json({
      success: false,
      error: "CIT report only available for agricultural commodities",
    });
  }

  try {
    const contractIds = Object.keys(CIT_CONTRACTS) as CITContractId[];
    const results: CITContractData[] = [];

    // Get base URL for internal API calls
    const baseUrl = new URL(request.url).origin;

    // Fetch all contracts in parallel
    const allDataPromises = contractIds.map(async (contractId) => {
      const contract = CIT_CONTRACTS[contractId];
      const records = await fetchAllData(contract.code);

      // Also fetch Disaggregated COT data for accurate MM positions
      const disaggRecords = await fetchDisaggregatedData(contractId, baseUrl);

      if (records.length === 0) {
        return null;
      }

      // Create a map of disaggregated data by date for easy lookup
      const disaggByDate = new Map<string, COTRecord>();
      for (const d of disaggRecords) {
        disaggByDate.set(d.date, d);
      }

      // Get latest record and previous for change calculation
      const latest = records[records.length - 1];
      const previous = records.length > 1 ? records[records.length - 2] : null;
      const change = previous ? latest.indexNet - previous.indexNet : 0;

      // Get MM data from disaggregated report for latest date
      const latestDisagg = disaggByDate.get(latest.date);
      const latestMMNet = latestDisagg ? latestDisagg.mmNetAll : latest.nonCommNet; // fallback to nonCommNet if not found

      // Calculate weekly changes for std dev calculation
      const weeklyChanges: number[] = [];
      for (let i = 1; i < records.length; i++) {
        weeklyChanges.push(records[i].indexNet - records[i - 1].indexNet);
      }

      // Calculate std dev of changes
      let isChangeSignificant = false;
      if (weeklyChanges.length > 10) {
        const mean = weeklyChanges.reduce((a, b) => a + b, 0) / weeklyChanges.length;
        const variance = weeklyChanges.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / weeklyChanges.length;
        const stdDev = Math.sqrt(variance);
        isChangeSignificant = Math.abs(change) > 2 * stdDev;
      }

      // Calculate percentile for %OI
      const pctOIValues = records.map(r => r.indexPctOI).sort((a, b) => a - b);
      const currentPctOI = latest.indexPctOI;
      const rank = pctOIValues.filter(v => v < currentPctOI).length;
      const percentile = (rank / pctOIValues.length) * 100;
      const isPctOIExtreme = percentile >= 98 || percentile <= 2;
      const isPctOIHigh = percentile >= 98;

      // Calculate record max/min
      let recordMax = -Infinity;
      let recordMin = Infinity;
      for (const r of records) {
        if (r.indexNet > recordMax) recordMax = r.indexNet;
        if (r.indexNet < recordMin) recordMin = r.indexNet;
      }

      // % of max (current position as % of record maximum)
      const pctMax = recordMax > 0 ? (latest.indexNet / recordMax) * 100 : 0;

      // Calculate roll position metrics (MM - Index) using Disaggregated MM data
      const rollValues: number[] = [];
      for (const r of records) {
        const disagg = disaggByDate.get(r.date);
        const mmNet = disagg ? disagg.mmNetAll : r.nonCommNet; // fallback to nonCommNet
        rollValues.push(mmNet - r.indexNet);
      }

      let rollMin = Math.min(...rollValues);
      let rollMax = Math.max(...rollValues);
      const currentRoll = latestMMNet - latest.indexNet;

      // Calculate Z-score for roll position
      const rollMean = rollValues.reduce((a, b) => a + b, 0) / rollValues.length;
      const rollVariance = rollValues.reduce((sum, val) => sum + Math.pow(val - rollMean, 2), 0) / rollValues.length;
      const rollStdDev = Math.sqrt(rollVariance);
      const rollZScore = rollStdDev > 0 ? (currentRoll - rollMean) / rollStdDev : 0;

      // % of min (current as % of historical minimum - for tracking extremes)
      const pctOfMin = rollMin < 0 ? (currentRoll / rollMin) * 100 : 0;

      // Historical data for charts - use Disaggregated MM data
      const historicalData = records.map(r => {
        const disagg = disaggByDate.get(r.date);
        const mmNet = disagg ? disagg.mmNetAll : r.nonCommNet; // fallback to nonCommNet
        return {
          date: r.date,
          indexNet: r.indexNet,
          indexPctOI: r.indexPctOI,
          mmNet: mmNet,
          mmMinusIndex: mmNet - r.indexNet,
        };
      });

      return {
        id: contractId,
        name: contract.name,
        latestDate: latest.date,
        indexNet: latest.indexNet,
        indexPctOI: latest.indexPctOI,
        mmNet: latestMMNet,
        mmMinusIndex: currentRoll,
        change,
        isChangeSignificant,
        isPctOIExtreme,
        isPctOIHigh,
        recordMax: recordMax === -Infinity ? 0 : recordMax,
        recordMin: recordMin === Infinity ? 0 : recordMin,
        pctMax,
        rollMin,
        rollMax,
        rollZScore,
        pctOfMin,
        historicalData,
      } as CITContractData;
    });

    const allData = await Promise.all(allDataPromises);

    for (const data of allData) {
      if (data) results.push(data);
    }

    // Get latest report date
    const reportDate = results.length > 0 ? results[0].latestDate : "";

    return NextResponse.json({
      success: true,
      sector,
      reportDate,
      contracts: results,
    });
  } catch (error) {
    console.error("Error fetching CIT data:", error);
    return NextResponse.json({
      success: false,
      error: "Failed to fetch CIT data",
    });
  }
}
