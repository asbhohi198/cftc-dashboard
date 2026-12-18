import { NextResponse } from "next/server";
import { cotCache } from "../cot/route";
import { clearCOTFetchCache } from "@/lib/fetch-cot";

export async function GET() {
  // Clear the COT cache
  cotCache.clear();
  clearCOTFetchCache();

  return NextResponse.json({
    success: true,
    message: "Cache cleared successfully",
    timestamp: new Date().toISOString(),
  });
}
