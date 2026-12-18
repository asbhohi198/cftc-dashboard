import { NextRequest, NextResponse } from "next/server";
import { CFTC_CONTRACTS, ContractId, COTRecord, ReportType } from "@/lib/cftc";
import { fetchCOTHistory } from "@/lib/fetch-cot";

// In-memory cache - exported for cache clearing
export const cotCache: Map<string, { data: COTRecord[]; timestamp: number }> = new Map();
const CACHE_DURATION = 60 * 60 * 1000; // 1 hour

async function fetchAllData(contractCode: string, reportType: Exclude<ReportType, "matif">, refresh = false): Promise<COTRecord[]> {
  return fetchCOTHistory(contractCode, reportType, { refresh });
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const contractId = searchParams.get("contract") as ContractId;
  const forceRefresh = searchParams.get("refresh") === "true";

  if (!contractId || !CFTC_CONTRACTS[contractId]) {
    return NextResponse.json(
      { success: false, error: "Invalid contract ID" },
      { status: 400 }
    );
  }

  const contract = CFTC_CONTRACTS[contractId];

  // Handle Matif contracts by proxying to matif-cot API
  if (contract.reportType === "matif") {
    const baseUrl = new URL(request.url).origin;
    try {
      const res = await fetch(`${baseUrl}/api/matif-cot?contract=${contractId}&format=cot`, {
        cache: "no-store",
      });
      const json = await res.json();
      if (json.success) {
        return NextResponse.json({
          success: true,
          contract: {
            id: contractId,
            name: contract.name,
            exchange: contract.exchange,
            code: contract.code,
            category: contract.category,
            reportType: contract.reportType,
          },
          data: json.data,
          cached: false,
        });
      } else {
        return NextResponse.json(
          { success: false, error: json.error || "Failed to fetch Matif data" },
          { status: 500 }
        );
      }
    } catch (error) {
      console.error("Error fetching Matif COT data:", error);
      return NextResponse.json(
        { success: false, error: "Failed to fetch Matif data" },
        { status: 500 }
      );
    }
  }

  const cacheKey = `cot_${contractId}`;

  // Check cache (skip if force refresh requested)
  if (!forceRefresh) {
    const cached = cotCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
      return NextResponse.json({
        success: true,
        contract: {
        id: contractId,
        name: contract.name,
        exchange: contract.exchange,
        code: contract.code,
        category: contract.category,
        reportType: contract.reportType,
      },
      data: cached.data,
      cached: true,
    });
    }
  }

  try {
    const data = await fetchAllData(contract.code, contract.reportType, forceRefresh);

    // Update cache
    cotCache.set(cacheKey, { data, timestamp: Date.now() });

    return NextResponse.json({
      success: true,
      contract: {
        id: contractId,
        name: contract.name,
        exchange: contract.exchange,
        code: contract.code,
        category: contract.category,
        reportType: contract.reportType,
      },
      data,
      cached: false,
    });
  } catch (error) {
    console.error("Error fetching COT data:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch data" },
      { status: 500 }
    );
  }
}
