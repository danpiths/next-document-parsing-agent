import { NextRequest, NextResponse } from "next/server";
import { fetchAction } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { email, password, flow } = body;

    if (!email || !password) {
      return NextResponse.json(
        { error: "Email and password are required" },
        { status: 400 }
      );
    }

    // Use the existing auth signIn function
    const result = await fetchAction(api.auth.signIn, {
      provider: "password",
      params: { email, password, flow: flow || "signIn" },
    });

    console.log("Auth result structure:", JSON.stringify(result, null, 2));
    
    // Also try to decode the token to see its structure
    if (result.tokens?.token) {
      try {
        const tokenParts = result.tokens.token.split('.');
        if (tokenParts.length === 3) {
          const payload = JSON.parse(atob(tokenParts[1]));
          console.log("Token payload:", JSON.stringify(payload, null, 2));
        }
      } catch (e) {
        console.log("Could not decode token:", e);
      }
    }

    // Extract the auth token from the result
    // Convex auth typically returns tokens in different formats
    let authToken = null;
    let refreshToken = null;

    if (result.tokens) {
      // Handle tokens object structure
      authToken = result.tokens.token;
      refreshToken = result.tokens.refreshToken;
    }else if (result.redirect) {
      // Handle redirect-based auth (might contain tokens in URL)
      throw new Error("Redirect-based auth not supported in API mode");
    }

    if (!authToken) {
      throw new Error("Authentication failed - no auth token received");
    }

    return NextResponse.json({ 
      success: true, 
      authToken: authToken,
      refreshToken: refreshToken,
      debug: result
    });
  } catch (error) {
    console.error("Signin error:", error);
    return NextResponse.json(
      { 
        error: error instanceof Error ? error.message : "Authentication failed" 
      },
      { status: 401 }
    );
  }
}
