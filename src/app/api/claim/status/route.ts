import { NextRequest, NextResponse } from "next/server";
import { fetchQuery } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";
import { Id } from "../../../../../convex/_generated/dataModel";
import { requireAuth } from "../../../../lib/auth";

export async function GET(request: NextRequest) {
  try {
    // Verify user authentication
    const authenticatedUser = await requireAuth(request.headers);
    
    const { searchParams } = new URL(request.url);
    const claimId = searchParams.get("claimId");

    if (!claimId) {
      return NextResponse.json(
        { error: "Claim ID is required" },
        { status: 400 }
      );
    }

    // Get claim status using the authenticated user's ID
    const claimStatus = await fetchQuery(api.claims.getClaimStatusWithUserId, {
      claimId: claimId as Id<"claims">,
      userId: authenticatedUser._id,
    });

    if (!claimStatus) {
      return NextResponse.json(
        { error: "Claim not found or access denied" },
        { status: 404 }
      );
    }

    // Determine if claim is completed
    const isCompleted = ["approved", "denied", "requires_review"].includes(claimStatus.status);
    
    return NextResponse.json({ 
      success: true,
      claimId: claimStatus._id,
      status: claimStatus.status,
      isCompleted,
      analysis: claimStatus.analysis,
      updatedAt: claimStatus.updatedAt,
      // Include analysis progress if available
      analysisProgress: claimStatus.analysis?.analysisProgress,
    });
  } catch (error) {
    console.error("Status polling error:", error);
    
    // Handle authentication errors with appropriate status codes
    if (error instanceof Error) {
      if (error.message.includes("Authentication token required") || 
          error.message.includes("Invalid or expired")) {
        return NextResponse.json(
          { error: error.message },
          { status: 401 }
        );
      }
    }
    
    return NextResponse.json(
      { 
        error: error instanceof Error ? error.message : "Status polling failed" 
      },
      { status: 500 }
    );
  }
}
