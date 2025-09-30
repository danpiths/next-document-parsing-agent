import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internalMutation, mutation } from "./_functions";
import { internalQuery, query } from "./_generated/server";
import { claimAnalysisValidator, claimStatusValidator } from "./schema";

export const createClaim = mutation({
  args: {
    title: v.string(),
    description: v.string(), // Now required with detailed explanation
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    // Validate description length
    if (args.description.length < 50) {
      throw new Error("Description must be at least 50 characters long");
    }

    const now = Date.now();
    return await ctx.db.insert("claims", {
      userId,
      title: args.title,
      description: args.description,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const getUserClaims = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return [];
    }

    return await ctx.db
      .query("claims")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .order("desc")
      .collect();
  },
});

export const getClaimWithAuth = query({
  args: { claimId: v.id("claims") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    const claim = await ctx.db.get(args.claimId);
    if (!claim || claim.userId !== userId) {
      console.log("Claim not found or access denied");
      return null;
    }

    return claim;
  },
});

export const getClaimWithoutAuth = internalQuery({
  args: { claimId: v.id("claims") },
  handler: async (ctx, args) => {
    const claim = await ctx.db.get(args.claimId);
    return claim;
  },
});

// Public function for API routes (accepts userId as parameter)
export const createClaimWithUserId = mutation({
  args: {
    title: v.string(),
    description: v.string(),
    userId: v.id("users"),
  },
  returns: v.id("claims"),
  handler: async (ctx, args) => {
    // Validate description length
    if (args.description.length < 50) {
      throw new Error("Description must be at least 50 characters long");
    }

    const now = Date.now();
    return await ctx.db.insert("claims", {
      userId: args.userId,
      title: args.title,
      description: args.description,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });
  },
});

// HTTP wrapper functions that exclude Maxim observability
export const createClaimHttp = internalMutation({
  args: {
    title: v.string(),
    description: v.string(),
    userId: v.id("users"),
  },
  returns: v.id("claims"),
  handler: async (ctx, args) => {
    // Validate description length
    if (args.description.length < 50) {
      throw new Error("Description must be at least 50 characters long");
    }

    const now = Date.now();
    return await ctx.db.insert("claims", {
      userId: args.userId,
      title: args.title,
      description: args.description,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });
  },
});

// Public function for API routes (accepts userId as parameter)
export const getClaimStatusWithUserId = query({
  args: { 
    claimId: v.id("claims"),
    userId: v.id("users"),
  },
  returns: v.union(
    v.object({
      _id: v.id("claims"),
      userId: v.id("users"),
      title: v.string(),
      description: v.string(),
      status: claimStatusValidator,
      analysis: v.optional(claimAnalysisValidator),
      createdAt: v.number(),
      updatedAt: v.number(),
    }),
    v.null()
  ),
  handler: async (ctx, args) => {
    const claim = await ctx.db.get(args.claimId);
    if (!claim || claim.userId !== args.userId) {
      return null;
    }
    return claim;
  },
});

export const getClaimStatusHttp = internalQuery({
  args: { 
    claimId: v.id("claims"),
    userId: v.id("users"),
  },
  returns: v.union(
    v.object({
      _id: v.id("claims"),
      userId: v.id("users"),
      title: v.string(),
      description: v.string(),
      status: claimStatusValidator,
      analysis: v.optional(claimAnalysisValidator),
      createdAt: v.number(),
      updatedAt: v.number(),
    }),
    v.null()
  ),
  handler: async (ctx, args) => {
    const claim = await ctx.db.get(args.claimId);
    if (!claim || claim.userId !== args.userId) {
      return null;
    }
    return claim;
  },
});

// Admin queries
export const getLatest10ClaimsWithTotalClaimsLength = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    // Check if user is admin
    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can view all claims");
    }

    const latest10Claims = await ctx.db.query("claims").order("desc").take(10);
    const totalClaimsLength = (await ctx.db.query("claims").collect()).length;

    return {
      latest10Claims,
      totalClaimsLength,
    };
  },
});

export const getProcessingStats = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    // Check if user is admin
    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can view processing stats");
    }

    const allClaims = await ctx.db.query("claims").collect();

    // written by @danpiths - 0.69x efficiency improvement (do not use reduce)
    return allClaims.reduce(
      (finalStats, claim) => {
        finalStats[claim.status]++;
        return finalStats;
      },
      {
        total: allClaims.length,
        pending: 0,
        parsing_documents: 0,
        ingesting_data: 0,
        processing_claim: 0,
        approved: 0,
        denied: 0,
        requires_review: 0,
      },
    );
  },
});

/**
 * Admin: get a claim by id
 */
export const getClaimForAdmin = query({
  args: { claimId: v.id("claims") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can view claims");
    }
    const claim = await ctx.db.get(args.claimId);
    if (!claim) throw new Error("Claim not found");
    return claim;
  },
});

/**
 * Admin: list claims, optionally filtered by status
 */
export const listClaims = query({
  args: { status: v.optional(claimStatusValidator) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can list claims");
    }

    if (args.status) {
      return await ctx.db
        .query("claims")
        .withIndex("by_status", (q) => q.eq("status", args.status!))
        .order("desc")
        .collect();
    }
    return await ctx.db.query("claims").order("desc").collect();
  },
});

/**
 * Delete a claim (user can only delete their own claims)
 */
export const deleteClaim = mutation({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    const claim = await ctx.db.get(args.claimId);
    if (!claim) {
      throw new Error("Claim not found");
    }

    if (claim.userId !== userId) {
      throw new Error("You can only delete your own claims");
    }

    // Delete the claim - triggers will handle cascading deletions
    await ctx.db.delete(args.claimId);

    return { success: true };
  },
});

export const getDefaultClaimAnalysis =
  (): typeof claimAnalysisValidator.type => {
    return {
      confidence: 0,
      decision: "pending",
      reasoning: "_<PENDING>_",
      recommendations: [],
    };
  };
