import { NextResponse } from "next/server";
import { CFTC_CONTRACTS, COTRecord } from "@/lib/cftc";
import { fetchCOTHistory } from "@/lib/fetch-cot";

// Contract configurations for G&O
const GO_CONTRACTS = [
  { id: "corn" as const, label: "C", name: "Corn" },
  { id: "chicago-wheat" as const, label: "W", name: "Chicago Wheat" },
  { id: "kansas-wheat" as const, label: "KW", name: "Kansas Wheat" },
  { id: "minneapolis-wheat" as const, label: "MW", name: "Minneapolis Wheat" },
  { id: "soybeans" as const, label: "S", name: "Soybeans" },
  { id: "soymeal" as const, label: "SM", name: "Soymeal" },
  { id: "soyoil" as const, label: "BO", name: "Soyoil" },
  { id: "canola" as const, label: "RS", name: "Canola" },
];

interface MMSplitData {
  label: string;
  name: string;
  oc: number;
  nc: number;
  netMM: number;
  ocChange: number;
  ncChange: number;
  netMMChange: number;
}

// In-memory cache
const cache: Map<string, { data: COTRecord[]; timestamp: number }> = new Map();
const CACHE_DURATION = 60 * 60 * 1000; // 1 hour

async function fetchContractData(contractCode: string): Promise<COTRecord[]> {
  const cacheKey = `mm_splits_${contractCode}`;
  const cached = cache.get(cacheKey);

  if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
    return cached.data;
  }

  const currentYear = new Date().getFullYear();
  // Recent history is enough for the latest change, plus the current release file
  const allRecords = await fetchCOTHistory(contractCode, "disagg", { startYear: currentYear - 1 });

  cache.set(cacheKey, { data: allRecords, timestamp: Date.now() });

  return allRecords;
}

export async function GET() {
  try {
    // Fetch data for all contracts in parallel
    const results = await Promise.all(
      GO_CONTRACTS.map(async (contract) => {
        const contractConfig = CFTC_CONTRACTS[contract.id];
        const data = await fetchContractData(contractConfig.code);

        if (data.length < 2) {
          return null;
        }

        const latest = data[data.length - 1];
        const previous = data[data.length - 2];

        return {
          label: contract.label,
          name: contract.name,
          oc: latest.mmNetOld,
          nc: latest.mmNetOther,
          netMM: latest.mmNetAll,
          ocChange: latest.mmNetOld - previous.mmNetOld,
          ncChange: latest.mmNetOther - previous.mmNetOther,
          netMMChange: latest.mmNetAll - previous.mmNetAll,
          positionDate: latest.date,
        };
      })
    );

    // Filter out any failed requests
    const validResults = results.filter((r): r is MMSplitData & { positionDate: string } => r !== null);

    // Get position date from first result
    const positionDate = validResults.length > 0 ? validResults[0].positionDate : "";

    // Remove positionDate from individual items
    const finalData: MMSplitData[] = validResults.map(({ positionDate: _, ...rest }) => rest);

    return NextResponse.json({
      success: true,
      positionDate,
      data: finalData,
    });
  } catch (error) {
    console.error("Error fetching MM splits data:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch data" },
      { status: 500 }
    );
  }
}
