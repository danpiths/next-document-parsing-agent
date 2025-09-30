import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import OpenAI from "openai";
import { internalMutation, mutation } from "./_functions";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalQuery,
  query,
} from "./_generated/server";
import { claimStatusValidator } from "./schema";

// Type definition for search results with similarity scores
export type ChunkSearchResult = Doc<"chunks"> & {
  _score: number;
  documentTitle: string;
};

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }
    return await ctx.storage.generateUploadUrl();
  },
});

export const generatePolicyUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    // Check if user is admin
    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can upload policy documents");
    }

    return await ctx.storage.generateUploadUrl();
  },
});

// Public versions for API routes (authentication handled in Next.js)
export const generateUploadUrlPublic = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    return await ctx.storage.generateUploadUrl();
  },
});

export const generatePolicyUploadUrlPublic = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    return await ctx.storage.generateUploadUrl();
  },
});

// Public function for API routes (accepts userId directly)
export const saveDocumentsWithUserId = mutation({
  args: {
    documents: v.array(
      v.object({
        claimId: v.optional(v.id("claims")), // Optional for policy documents
        fileName: v.string(),
        fileType: v.union(v.literal("claim"), v.literal("policy")),
        storageId: v.id("_storage"),
        documentFormat: v.string(), // Only LlamaParse supported formats
        fileSize: v.optional(v.number()),
        contentType: v.optional(v.string()),
      }),
    ),
    userId: v.id("users"),
  },
  returns: v.object({
    documentIds: v.array(v.id("documents")),
  }),
  handler: async (ctx, args) => {
    // Verify claim ownership if claimId is provided
    if (args.documents.some((doc) => doc.claimId)) {
      const claimIds = Array.from(
        new Set(args.documents.map((doc) => doc.claimId)),
      ).filter((id) => id !== null && id !== undefined);

      const claims = (
        await Promise.all(claimIds.map((claimId) => ctx.db.get(claimId)))
      ).filter((c) => c !== null);

      if (claims.some((claim) => claim.userId !== args.userId)) {
        throw new Error("Claim not found or access denied");
      }
    }

    const documentIds = await Promise.all(
      args.documents.map(
        async (doc) =>
          await ctx.db.insert("documents", {
            claimId: doc.claimId,
            userId: args.userId,
            fileName: doc.fileName,
            fileType: doc.fileType,
            storageId: doc.storageId,
            documentFormat: doc.documentFormat,
            uploadedAt: Date.now(),
            fileSize: doc.fileSize,
            contentType: doc.contentType,
          }),
      ),
    );

    // Schedule document processing (with Maxim tracing)
    await ctx.scheduler.runAfter(0, internal.documents.processDocuments, {
      documentIds,
    });

    return {
      documentIds,
    };
  },
});

export const saveDocuments = mutation({
  args: {
    documents: v.array(
      v.object({
        claimId: v.optional(v.id("claims")), // Optional for policy documents
        fileName: v.string(),
        fileType: v.union(v.literal("claim"), v.literal("policy")),
        storageId: v.id("_storage"),
        documentFormat: v.string(), // Only LlamaParse supported formats
        fileSize: v.optional(v.number()),
        contentType: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    // Verify claim ownership if claimId is provided
    if (args.documents.some((doc) => doc.claimId)) {
      const claimIds = Array.from(
        new Set(args.documents.map((doc) => doc.claimId)),
      ).filter((id) => id !== null && id !== undefined);

      const claims = (
        await Promise.all(claimIds.map((claimId) => ctx.db.get(claimId)))
      ).filter((c) => c !== null);

      if (claims.some((claim) => claim.userId !== userId)) {
        throw new Error("Claim not found or access denied");
      }
    }

    const policyDocuments = args.documents.filter(
      (doc) => doc.fileType === "policy",
    );

    // For policy documents, ensure user is admin
    if (policyDocuments.length > 0) {
      const user = await ctx.db.get(userId);
      if (!user || user.role !== "admin") {
        throw new Error("Only admins can upload policy documents");
      }
    }

    const documentIds = await Promise.all(
      args.documents.map(
        async (doc) =>
          await ctx.db.insert("documents", {
            claimId: doc.claimId,
            userId,
            fileName: doc.fileName,
            fileType: doc.fileType,
            storageId: doc.storageId,
            documentFormat: doc.documentFormat,
            uploadedAt: Date.now(),
            fileSize: doc.fileSize,
            contentType: doc.contentType,
          }),
      ),
    );

    // Schedule document processing
    await ctx.scheduler.runAfter(0, internal.documents.processDocuments, {
      documentIds,
    });

    return documentIds;
  },
});

export const getDocumentsById = internalQuery({
  args: { documentIds: v.array(v.id("documents")) },
  handler: async (ctx, args) => {
    return await Promise.all(
      args.documentIds.map(async (documentId) => await ctx.db.get(documentId)),
    );
  },
});

export const getClaimDocuments = query({
  args: { claimId: v.id("claims") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return [];
    }

    // Verify claim ownership
    const claim = await ctx.db.get(args.claimId);
    if (!claim || claim.userId !== userId) {
      return [];
    }

    const documents = await ctx.db
      .query("documents")
      .withIndex("by_claim", (q) => q.eq("claimId", args.claimId))
      .collect();
    const policyDocuments = await ctx.db
      .query("documents")
      .withIndex("by_user_and_file_type", (q) =>
        q.eq("userId", userId).eq("fileType", "policy"),
      )
      .collect();

    return Promise.all([
      ...documents.map(async (doc) => ({
        ...doc,
        url: await ctx.storage.getUrl(doc.storageId),
      })),
      ...policyDocuments.map(async (doc) => ({
        ...doc,
        url: await ctx.storage.getUrl(doc.storageId),
      })),
    ]);
  },
});

// Internal query to combine all claim documents for a claimId and all policy documents for the user,
// each annotated with a resolved signed URL (may be null if unavailable)
export const getClaimAndUserPolicyDocsWithUrls = internalQuery({
  args: {
    claimId: v.id("claims"),
    userId: v.id("users"),
  },
  handler: async (ctx, args) => {
    // Fetch claim documents for the given claim
    const claimDocs = await ctx.db
      .query("documents")
      .withIndex("by_claim", (q) => q.eq("claimId", args.claimId))
      .collect();

    // Fetch all policy documents for the user
    const policyDocs = await ctx.db
      .query("documents")
      .withIndex("by_user_and_file_type", (q) =>
        q.eq("userId", args.userId).eq("fileType", "policy"),
      )
      .collect();

    // Resolve signed URLs for both sets and merge into a single array
    const withUrls = await Promise.all(
      [...claimDocs, ...policyDocs].map(async (doc) => ({
        ...doc,
        url: await ctx.storage.getUrl(doc.storageId),
      })),
    );

    return withUrls;
  },
});

export const getPolicyDocuments = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return [];
    }

    // Check if user is admin
    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can view policy documents");
    }

    const documents = await ctx.db
      .query("documents")
      .withIndex("by_file_type", (q) => q.eq("fileType", "policy"))
      .order("desc")
      .collect();

    // Fetch user email for each document
    const documentsWithUserEmail = await Promise.all(
      documents.map(async (doc) => {
        const docUser = await ctx.db.get(doc.userId);
        return {
          ...doc,
          userEmail: docUser?.email || "Unknown user",
        };
      }),
    );

    return documentsWithUserEmail;
  },
});

export const getUserPolicyDocumentId = internalQuery({
  args: {
    userId: v.id("users"),
  },
  handler: async (ctx, args) => {
    return (
      await ctx.db
        .query("documents")
        .withIndex("by_user_and_file_type", (q) =>
          q.eq("userId", args.userId).eq("fileType", "policy"),
        )
        .unique()
    )?._id;
  },
});

export const deletePolicyDocument = mutation({
  args: {
    documentId: v.id("documents"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    // Check if user is admin
    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can delete policy documents");
    }

    // Get the document to verify it's a policy document
    const document = await ctx.db.get(args.documentId);
    if (!document) {
      throw new Error("Document not found");
    }

    if (document.fileType !== "policy") {
      throw new Error("Can only delete policy documents through this endpoint");
    }

    // Delete associated chunks first
    const chunks = await ctx.db
      .query("chunks")
      .withIndex("by_document", (q) => q.eq("documentId", args.documentId))
      .collect();

    for (const chunk of chunks) {
      await ctx.db.delete(chunk._id);
    }

    // Delete the storage file
    await ctx.storage.delete(document.storageId);

    // Delete the document record
    await ctx.db.delete(args.documentId);
  },
});

// Helper function to find user by email
export const findUserByEmail = internalQuery({
  args: { email: v.string() },
  returns: v.union(v.id("users"), v.null()),
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .unique();
    return user?._id ?? null;
  },
});

// Helper function to clean up failed upload
export const cleanupFailedUpload = internalMutation({
  args: { storageId: v.id("_storage") },
  returns: v.null(),
  handler: async (ctx, args) => {
    try {
      await ctx.storage.delete(args.storageId);
    } catch (error) {
      console.error("Failed to delete file from storage:", error);
      throw error;
    }
    return null;
  },
});

// Public function for API routes (accepts userId directly)
export const savePolicyDocumentsWithUserId = mutation({
  args: {
    targetUserId: v.id("users"),
    documents: v.array(
      v.object({
        fileName: v.string(),
        storageId: v.id("_storage"),
        documentFormat: v.string(),
        fileSize: v.optional(v.number()),
        contentType: v.optional(v.string()),
      }),
    ),
  },
  returns: v.object({
    documentIds: v.array(v.id("documents")),
  }),
  handler: async (ctx, args) => {
    try {
      const documentIds = await Promise.all(
        args.documents.map(
          async (doc): Promise<Id<"documents">> =>
            await ctx.db.insert("documents", {
              claimId: undefined, // Policy documents don't belong to claims
              userId: args.targetUserId,
              fileName: doc.fileName,
              fileType: "policy",
              storageId: doc.storageId,
              documentFormat: doc.documentFormat,
              uploadedAt: Date.now(),
              fileSize: doc.fileSize,
              contentType: doc.contentType,
            }),
        ),
      );

      // Schedule document processing for policy documents (with Maxim tracing)
      await ctx.scheduler.runAfter(0, internal.documents.processDocuments, {
        documentIds,
      });

      return {
        documentIds,
      };
    } catch (error) {
      // Clean up the uploaded file on any error
      await Promise.all(
        args.documents.map(
          async (doc) =>
            await ctx.runMutation(internal.documents.cleanupFailedUpload, {
              storageId: doc.storageId,
            }),
        ),
      );
      const errorMessage =
        error instanceof Error
          ? error.message
          : "Failed to save policy document";
      throw new Error(errorMessage);
    }
  },
});

export const savePolicyDocuments = mutation({
  args: {
    userEmail: v.string(),
    documents: v.array(
      v.object({
        fileName: v.string(),
        storageId: v.id("_storage"),
        documentFormat: v.string(),
        fileSize: v.optional(v.number()),
        contentType: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const adminUserId = await getAuthUserId(ctx);
    if (!adminUserId) {
      throw new Error("Not authenticated");
    }

    // Check if current user is admin
    const adminUser = await ctx.db.get(adminUserId);
    if (!adminUser || adminUser.role !== "admin") {
      throw new Error("Only admins can upload policy documents");
    }

    try {
      // Find the target user by email
      const targetUserId: Id<"users"> | null = await ctx.runQuery(
        internal.documents.findUserByEmail,
        {
          email: args.userEmail,
        },
      );

      if (!targetUserId) {
        // User not found - clean up the uploaded file
        throw new Error(
          `User with email ${args.userEmail} not found. Please make sure the user exists in the system.`,
        );
      }

      const documentIds = await Promise.all(
        // Create the document record attached to the target user
        args.documents.map(
          async (doc): Promise<Id<"documents">> =>
            await ctx.db.insert("documents", {
              claimId: undefined, // Policy documents don't belong to claims
              userId: targetUserId, // Attach to target user, not admin
              fileName: doc.fileName,
              fileType: "policy",
              storageId: doc.storageId,
              documentFormat: doc.documentFormat,
              uploadedAt: Date.now(),
              fileSize: doc.fileSize,
              contentType: doc.contentType,
            }),
        ),
      );

      // Schedule document processing for policy documents
      await ctx.scheduler.runAfter(0, internal.documents.processDocuments, {
        documentIds,
      });

      return {
        documentIds,
      };
    } catch (error) {
      // Clean up the uploaded file on any error
      await Promise.all(
        args.documents.map(
          async (doc) =>
            await ctx.runMutation(internal.documents.cleanupFailedUpload, {
              storageId: doc.storageId,
            }),
        ),
      );
      const errorMessage =
        error instanceof Error
          ? error.message
          : "Failed to save policy document";
      throw new Error(errorMessage);
    }
  },
});

// LlamaParse supported file types only - consolidated validation
export const LLAMAPARSE_SUPPORTED_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-word.document.macroEnabled.12",
  "application/vnd.ms-word.template.macroEnabled.12",
  "application/rtf",
  "text/plain",
  "application/xml",
  "application/x-abiword",
  "application/x-iwork-keynote-sffkey",
  "application/vnd.apple.pages",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
  "application/vnd.ms-powerpoint.template.macroEnabled.12",
  "application/vnd.openxmlformats-officedocument.presentationml.template",
  "application/epub+zip",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/bmp",
  "image/svg+xml",
  "image/tiff",
  "image/webp",
  "image/heic",
  "text/html",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.ms-excel.sheet.macroEnabled.12",
  "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
  "text/csv",
  "text/tab-separated-values",
  "application/vnd.apple.numbers",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/x-dbf",
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
  "audio/webm",
  "application/x-hwp",
  "application/x-lwp",
  "application/x-cgm",
  "application/x-cwk",
  "application/x-mcw",
  "application/x-mw",
  "application/x-pbd",
  "application/x-sda",
  "application/x-sdd",
  "application/x-sdp",
  "application/x-sdw",
  "application/x-sgl",
  "application/x-sti",
  "application/x-sxi",
  "application/x-sxw",
  "application/x-stw",
  "application/x-sxg",
  "application/x-uof",
  "application/x-uop",
  "application/x-uot",
  "application/x-vor",
  "application/x-wpd",
  "application/x-wps",
  "application/x-zabw",
  "application/x-602",
  "application/x-dif",
  "application/x-sylk",
  "application/x-prn",
  "application/x-et",
  "application/x-fods",
  "application/x-uos1",
  "application/x-uos2",
  "application/x-wk1",
  "application/x-wk2",
  "application/x-wk3",
  "application/x-wk4",
  "application/x-wks",
  "application/x-123",
  "application/x-wq1",
  "application/x-wq2",
  "application/x-wb1",
  "application/x-wb2",
  "application/x-wb3",
  "application/x-qpw",
  "application/x-xlr",
  "application/x-eth",
];

export const getSupportedFileTypes = query({
  args: {},
  handler: async () => {
    return LLAMAPARSE_SUPPORTED_TYPES;
  },
});

export const processDocuments = internalAction({
  args: {
    documentIds: v.array(v.id("documents")),
  },
  handler: async (ctx, args) => {
    const documents = await ctx.runQuery(internal.documents.getDocumentsById, {
      documentIds: args.documentIds,
    });
    await Promise.all(
      documents.map(async (document) => {
        if (!document) {
          throw new Error("Document not found");
        }

        // Update claim status if this is a claim document
        if (document.claimId) {
          await ctx.runMutation(internal.documents.updateClaimStatus, {
            claimId: document.claimId,
            status: "parsing_documents",
          });
        }

        try {
          // Process document using the document processor
          const processedResult = await ctx.runAction(
            internal.documentProcessor.processDocumentContent,
            {
              documentId: document._id,
              storageId: document.storageId,
              documentFormat: document.documentFormat,
              fileName: document.fileName,
            },
          );

          // Update document with extracted text and metadata
          await ctx.runMutation(internal.documents.updateDocumentText, {
            documentId: document._id,
            extractedText: processedResult.extractedText,
          });

          // Create embeddings and store chunks
          await ctx.runAction(internal.documentsNode.createEmbeddings, {
            documentId: document._id,
          });
        } catch (error) {
          console.error("Document processing failed:", error);
          // Update claim status to flagged if processing fails
          if (document.claimId) {
            await ctx.runMutation(internal.documents.updateClaimStatus, {
              claimId: document.claimId,
              status: "requires_review",
            });
          }
        }
      }),
    );

    const claimDoc = documents.find(
      (doc) => doc && doc.claimId !== null && doc.claimId !== undefined,
    );
    // For claim documents, schedule claim processing
    if (claimDoc) {
      // Schedule claim processing check
      await ctx.scheduler.runAfter(
        5000,
        internal.documents.checkAndProcessClaim,
        {
          claimId: claimDoc.claimId!,
        },
      );
    }
  },
});

export const getDocument = internalQuery({
  args: {
    documentId: v.id("documents"),
  },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.documentId);
  },
});

export const updateDocumentText = internalMutation({
  args: {
    documentId: v.id("documents"),
    extractedText: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.documentId, {
      extractedText: args.extractedText,
    });
  },
});

export const updateClaimStatus = internalMutation({
  args: {
    claimId: v.id("claims"),
    status: claimStatusValidator,
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.claimId, {
      status: args.status,
      updatedAt: Date.now(),
    });
  },
});

// Simplified embedding progress tracking
export const updateEmbeddingProgress = internalMutation({
  args: {
    documentId: v.id("documents"),
    processedChunks: v.number(),
    totalChunks: v.number(),
    status: v.union(
      v.literal("processing"),
      v.literal("completed"),
      v.literal("failed"),
    ),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.documentId, {
      embeddingStatus: args.status,
      embeddingProgress: {
        totalChunks: args.totalChunks,
        processedChunks: args.processedChunks,
        failedChunks: 0,
        lastProcessedAt: Date.now(),
      },
      embeddingError: args.error,
    });
  },
});

export const insertChunk = internalMutation({
  args: {
    documentId: v.id("documents"),
    userId: v.id("users"),
    claimId: v.optional(v.id("claims")),
    content: v.string(),
    embedding: v.array(v.float64()),
    chunkIndex: v.number(),
    startIndex: v.optional(v.number()),
    endIndex: v.optional(v.number()),
  },
  returns: v.id("chunks"),
  handler: async (ctx, args) => {
    return await ctx.db.insert("chunks", {
      documentId: args.documentId,
      userId: args.userId,
      claimId: args.claimId,
      content: args.content,
      embedding: args.embedding,
      chunkIndex: args.chunkIndex,
      startIndex: args.startIndex,
      endIndex: args.endIndex,
    });
  },
});

// Simple retry function for failed embeddings
export const storeChunk = internalMutation({
  args: {
    documentId: v.id("documents"),
    userId: v.id("users"),
    claimId: v.optional(v.id("claims")),
    content: v.string(),
    embedding: v.array(v.float64()),
    chunkIndex: v.number(),
    startIndex: v.optional(v.number()),
    endIndex: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("chunks", {
      documentId: args.documentId,
      userId: args.userId,
      claimId: args.claimId,
      content: args.content,
      embedding: args.embedding,
      chunkIndex: args.chunkIndex,
      startIndex: args.startIndex,
      endIndex: args.endIndex,
    });
  },
});

// Check if all documents for a claim have completed embedding processing
export const checkAndProcessClaim = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
      claimId: args.claimId,
    });
    if (!claim) {
      throw new Error("Claim not found");
    }

    if (claim.status === "ingesting_data") {
      return;
    }

    await ctx.runMutation(internal.documents.updateClaimStatus, {
      claimId: args.claimId,
      status: "ingesting_data",
    });

    // Get all documents for this claim
    const claimDocuments = await ctx.runQuery(
      internal.documents.getClaimDocumentsForProcessing,
      {
        claimId: args.claimId,
      },
    );

    // Check if all documents have completed embedding processing
    const allCompleted = claimDocuments.every(
      (doc) => doc.embeddingStatus === "completed",
    );

    const anyFailed = claimDocuments.some(
      (doc) => doc.embeddingStatus === "failed",
    );

    if (anyFailed) {
      // Some embeddings failed, mark claim as requiring review
      await ctx.runMutation(internal.documents.updateClaimStatus, {
        claimId: args.claimId,
        status: "requires_review",
      });
      console.log(
        `Claim ${args.claimId} requires review due to failed document embeddings`,
      );
    } else if (allCompleted) {
      // All embeddings are complete, proceed with claim processing
      await ctx.runAction(internal.documents.processClaim, {
        claimId: args.claimId,
      });
    } else {
      // Some documents are still processing, check again later
      console.log(
        `Claim ${args.claimId} still has documents processing, checking again in 5 seconds`,
      );
      await ctx.scheduler.runAfter(
        5000,
        internal.documents.checkAndProcessClaim,
        {
          claimId: args.claimId,
        },
      );
    }
  },
});

// Internal query to get claim documents for processing
export const getClaimDocumentsForProcessing = internalQuery({
  args: { claimId: v.id("claims") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("documents")
      .withIndex("by_claim", (q) => q.eq("claimId", args.claimId))
      .collect();
  },
});

export const processClaim = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    // Update claim status
    await ctx.runMutation(internal.documents.updateClaimStatus, {
      claimId: args.claimId,
      status: "processing_claim",
    });

    // Fire-and-forget analysis orchestration
    await ctx.scheduler.runAfter(0, internal.claimAINode.analyzeClaimAction, {
      claimId: args.claimId,
    });
  },
});

// Get policy processing statistics for admin dashboard
export const getPolicyProcessingStats = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    // Check if user is admin
    const user = await ctx.db.get(userId);
    if (!user || user.role !== "admin") {
      throw new Error("Only admins can view policy processing stats");
    }

    // Get all policy documents
    const policyDocuments = await ctx.db
      .query("documents")
      .withIndex("by_file_type", (q) => q.eq("fileType", "policy"))
      .collect();

    // Count chunks for all policy documents
    let totalChunks = 0;
    for (const doc of policyDocuments) {
      const chunks = await ctx.db
        .query("chunks")
        .withIndex("by_document", (q) => q.eq("documentId", doc._id))
        .collect();
      totalChunks += chunks.length;
    }

    // Calculate total size and processed documents
    const totalSize = policyDocuments.reduce((sum, doc) => {
      return sum + (doc.fileSize ?? 0);
    }, 0);

    const processedDocuments = policyDocuments.filter(
      (doc) => doc.extractedText,
    ).length;

    return {
      totalDocuments: policyDocuments.length,
      processedDocuments,
      pendingDocuments: policyDocuments.length - processedDocuments,
      totalChunks,
      totalSizeBytes: totalSize,
    };
  },
});

// Helper query to load chunk documents from vector search results
export const loadSearchResults = internalQuery({
  args: {
    chunkIds: v.array(v.id("chunks")),
  },
  handler: async (ctx, args): Promise<Doc<"chunks">[]> => {
    return (
      await Promise.all(
        args.chunkIds.map(async (chunkId) => await ctx.db.get(chunkId)),
      )
    ).filter((c) => c !== null);
  },
});

// Vector search utility for retrieving relevant document chunks
export const searchDocumentChunks = action({
  args: {
    claimId: v.optional(v.id("claims")),
    userId: v.id("users"),
    query: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<ChunkSearchResult[]> => {
    try {
      // Generate embedding for the search query
      const apiKey = process.env.CONVEX_OPENAI_API_KEY;
      if (!apiKey) {
        throw new Error(
          "CONVEX_OPENAI_API_KEY environment variable is required",
        );
      }

      const openai = new OpenAI({ apiKey });

      // Clean and prepare query text
      const cleanQuery = args.query.slice(0, 8000); // Respect token limits

      const response = await openai.embeddings.create({
        model: "text-embedding-ada-002",
        input: cleanQuery,
      });

      if (!response.data || response.data.length === 0) {
        throw new Error("No embedding data received from OpenAI");
      }

      const queryEmbedding = response.data[0].embedding;

      const policyDocumentId = await ctx.runQuery(
        internal.documents.getUserPolicyDocumentId,
        {
          userId: args.userId,
        },
      );

      if (!policyDocumentId) {
        throw new Error("No policy document found for user");
      }

      // Perform vector search
      const vectorSearchResults = await ctx.vectorSearch(
        "chunks",
        "by_content",
        {
          vector: queryEmbedding,
          limit: args.limit ?? 20,
          filter: args.claimId
            ? (q) => q.eq("claimId", args.claimId)
            : (q) => q.eq("documentId", policyDocumentId),
        },
      );

      // Load the actual chunk documents with fileType filtering
      const chunkIds = vectorSearchResults.map((result) => result._id);
      const chunks = await ctx.runQuery(internal.documents.loadSearchResults, {
        chunkIds,
      });

      const documentIds = Array.from(
        new Set(chunks.map((chunk) => chunk.documentId)),
      );
      const documents = (
        await ctx.runQuery(internal.documents.getDocumentsById, { documentIds })
      ).filter((doc) => doc !== null);

      // Add similarity scores to results
      const chunksWithScores = chunks.map((chunk) => {
        const searchResult = vectorSearchResults.find(
          (result) => result._id === chunk._id,
        );
        return {
          ...chunk,
          _score: searchResult?._score ?? 0,
          documentTitle:
            documents.find((doc) => doc._id === chunk.documentId)?.fileName ??
            "",
        };
      });

      return chunksWithScores.sort((a, b) => b._score - a._score);
    } catch (error) {
      console.error("Vector search failed:", error);
      return [];
    }
  },
});

const CHUNK_SIZE = 5000;
const CHUNK_OVERLAP = 100;

/**
 * Simple text chunking utility
 */
export const chunkTextAction = internalAction({
  args: {
    text: v.string(),
  },
  handler: (ctx, { text }) => {
    const chunks = [];
    let startIndex = 0;
    let chunkIndex = 0;

    // If text is shorter than or equal to chunk size, return single chunk
    if (text.length <= CHUNK_SIZE) {
      chunks.push({
        content: text.trim(),
        startIndex: 0,
        endIndex: text.length,
        chunkIndex: 0,
      });
      return chunks;
    }

    while (startIndex < text.length) {
      const endIndex = Math.min(startIndex + CHUNK_SIZE, text.length);
      const content = text.slice(startIndex, endIndex);

      chunks.push({
        content: content.trim(),
        startIndex,
        endIndex: startIndex + content.length,
        chunkIndex,
      });

      chunkIndex++;

      // Calculate next start index properly
      const nextStartIndex = startIndex + CHUNK_SIZE - CHUNK_OVERLAP;

      // Ensure we don't go backwards or create negative indices
      if (nextStartIndex <= startIndex) {
        break;
      }

      startIndex = nextStartIndex;

      // Break if we've reached the end
      if (startIndex >= text.length) break;
    }

    return chunks;
  },
});

// HTTP wrapper functions that exclude Maxim observability
export const savePolicyDocumentsHttp = internalMutation({
  args: {
    documents: v.array(
      v.object({
        fileName: v.string(),
        storageId: v.id("_storage"),
        documentFormat: v.string(),
        fileSize: v.optional(v.number()),
        contentType: v.optional(v.string()),
      }),
    ),
    targetUserId: v.id("users"),
  },
  returns: v.object({
    documentIds: v.array(v.id("documents")),
  }),
  handler: async (ctx, args) => {
    try {
      const documentIds = await Promise.all(
        args.documents.map(
          async (doc): Promise<Id<"documents">> =>
            await ctx.db.insert("documents", {
              claimId: undefined, // Policy documents don't belong to claims
              userId: args.targetUserId,
              fileName: doc.fileName,
              fileType: "policy",
              storageId: doc.storageId,
              documentFormat: doc.documentFormat,
              uploadedAt: Date.now(),
              fileSize: doc.fileSize,
              contentType: doc.contentType,
            }),
        ),
      );

      // Schedule document processing for policy documents (with Maxim tracing)
      await ctx.scheduler.runAfter(0, internal.documents.processDocuments, {
        documentIds,
      });

      return {
        documentIds,
      };
    } catch (error) {
      // Clean up the uploaded file on any error
      await Promise.all(
        args.documents.map(
          async (doc) =>
            await ctx.runMutation(internal.documents.cleanupFailedUpload, {
              storageId: doc.storageId,
            }),
        ),
      );
      const errorMessage =
        error instanceof Error
          ? error.message
          : "Failed to save policy document";
      throw new Error(errorMessage);
    }
  },
});

export const saveDocumentsHttp = internalMutation({
  args: {
    documents: v.array(
      v.object({
        claimId: v.optional(v.id("claims")),
        fileName: v.string(),
        fileType: v.union(v.literal("claim"), v.literal("policy")),
        storageId: v.id("_storage"),
        documentFormat: v.string(),
        fileSize: v.optional(v.number()),
        contentType: v.optional(v.string()),
      }),
    ),
    userId: v.id("users"),
  },
  returns: v.object({
    documentIds: v.array(v.id("documents")),
  }),
  handler: async (ctx, args) => {
    const documentIds = await Promise.all(
      args.documents.map(
        async (doc) =>
          await ctx.db.insert("documents", {
            claimId: doc.claimId,
            userId: args.userId,
            fileName: doc.fileName,
            fileType: doc.fileType,
            storageId: doc.storageId,
            documentFormat: doc.documentFormat,
            uploadedAt: Date.now(),
            fileSize: doc.fileSize,
            contentType: doc.contentType,
          }),
      ),
    );

    // Schedule document processing (with Maxim tracing)
    await ctx.scheduler.runAfter(0, internal.documents.processDocuments, {
      documentIds,
    });

    return {
      documentIds,
    };
  },
});

// HTTP version of processDocuments without Maxim tracing
export const processDocumentsHttp = internalAction({
  args: {
    documentIds: v.array(v.id("documents")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const documents = await ctx.runQuery(internal.documents.getDocumentsById, {
      documentIds: args.documentIds,
    });

    await Promise.all(
      documents.map(async (document) => {
        if (!document) return;

        try {
          // Process document using the existing processor (with Maxim tracing)
          const processedDoc = await ctx.runAction(
            internal.documentProcessor.processDocumentContent,
            {
              documentId: document._id,
              storageId: document.storageId,
              documentFormat: document.documentFormat,
              fileName: document.fileName,
            },
          );

          // Update document with extracted text
          await ctx.runMutation(internal.documents.updateDocumentText, {
            documentId: document._id,
            extractedText: processedDoc.extractedText,
          });

          // Generate embeddings using the original flow
          await ctx.runAction(internal.documentsNode.createEmbeddings, {
            documentId: document._id,
          });
        } catch (error) {
          console.error("Document processing failed:", error);
          // Update claim status to flagged if processing fails
          if (document.claimId) {
            await ctx.runMutation(internal.documents.updateClaimStatus, {
              claimId: document.claimId,
              status: "requires_review",
            });
          }
        }
      }),
    );

    // For claim documents, schedule claim processing check
    const claimDoc = documents.find(
      (doc) => doc && doc.claimId !== null && doc.claimId !== undefined,
    );
    if (claimDoc) {
      await ctx.scheduler.runAfter(
        5000,
        internal.documents.checkAndProcessClaim,
        {
          claimId: claimDoc.claimId!,
        },
      );
    }
  },
});

export const checkAndProcessClaimHttp = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const documents = await ctx.runQuery(
      internal.documents.getClaimDocumentsForProcessing,
      { claimId: args.claimId },
    );

    if (documents.length === 0) {
      console.log(`No documents found for claim ${args.claimId}`);
      return;
    }

    const allCompleted = documents.every(
      (doc) => doc.embeddingStatus === "completed",
    );
    const anyFailed = documents.some((doc) => doc.embeddingStatus === "failed");

    if (anyFailed) {
      await ctx.runMutation(internal.documents.updateClaimStatus, {
        claimId: args.claimId,
        status: "requires_review",
      });
      console.log(
        `Claim ${args.claimId} requires review due to failed document embeddings`,
      );
    } else if (allCompleted) {
      // All embeddings are complete, proceed with claim processing (with Maxim tracing)
      await ctx.runAction(internal.documents.processClaim, {
        claimId: args.claimId,
      });
    } else {
      // Some documents are still processing, check again later
      console.log(
        `Claim ${args.claimId} still has documents processing, checking again in 5 seconds`,
      );
      await ctx.scheduler.runAfter(
        5000,
        internal.documents.checkAndProcessClaim,
        {
          claimId: args.claimId,
        },
      );
    }
  },
});

export const processClaimHttp = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Update claim status
    await ctx.runMutation(internal.documents.updateClaimStatus, {
      claimId: args.claimId,
      status: "processing_claim",
    });

    // Fire-and-forget analysis orchestration (with Maxim tracing)
    await ctx.scheduler.runAfter(0, internal.claimAINode.analyzeClaimAction, {
      claimId: args.claimId,
    });
  },
});
