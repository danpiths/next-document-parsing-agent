import { Id } from "../../convex/_generated/dataModel";

export interface AuthUser {
  _id: Id<"users">;
  name?: string;
  email?: string;
  role: "admin" | "user";
}

export async function verifyAuthToken(authToken: string): Promise<AuthUser | null> {
  try {
    // Create a ConvexHttpClient with the auth token
    const { ConvexHttpClient } = await import("convex/browser");
    const { api } = await import("../../convex/_generated/api");
    
    const client = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
    
    // Set the auth token
    client.setAuth(authToken);
    
    // Query the user information
    const user = await client.query(api.users.getMePublic, {});

    if (!user) {
      return null;
    }

    return user as AuthUser;
  } catch (error) {
    console.error("Token verification failed:", error);
    return null;
  }
}

export function getAuthTokenFromHeaders(headers: Headers): string | null {
  const authHeader = headers.get("authorization");
  if (!authHeader) {
    return null;
  }

  // Support both "Bearer token" and just "token" formats
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.substring(7);
  }
  
  return authHeader;
}

export async function requireAuth(headers: Headers): Promise<AuthUser> {
  const authToken = getAuthTokenFromHeaders(headers);
  
  if (!authToken) {
    throw new Error("Authentication token required");
  }

  const user = await verifyAuthToken(authToken);
  
  if (!user) {
    throw new Error("Invalid or expired authentication token");
  }

  return user;
}

export async function requireAdminAuth(headers: Headers): Promise<AuthUser> {
  const user = await requireAuth(headers);
  
  if (user.role !== "admin") {
    throw new Error("Admin access required");
  }

  return user;
}
