"use node";

import { v } from "convex/values";
import { lookup } from "mime-types";
import OpenAI from "openai";
import { internalAction } from "./_generated/server";
import { RETRY_CONFIGS, withRetry } from "./utils/retry";
import { internal } from "./_generated/api";

interface ProcessedDocument {
  extractedText: string;
  wordCount: number;
  processingTime: number;
}

/**
 * Simplified document processing using LlamaParse exclusively
 */
export const processDocumentContent = internalAction({
  args: {
    documentId: v.id("documents"),
    storageId: v.id("_storage"),
    documentFormat: v.string(),
    fileName: v.string(),
  },
  handler: async (ctx, args): Promise<ProcessedDocument> => {
    const startTime = Date.now();
    console.log(
      `Processing document with LlamaParse: ${args.fileName} (${args.documentFormat})`,
    );

    try {
      // Get the file from storage
      const fileUrl = await ctx.storage.getUrl(args.storageId);
      if (!fileUrl) {
        throw new Error("File not found in storage");
      }

      // Download the file
      const response = await fetch(fileUrl);
      if (!response.ok) {
        throw new Error(`Failed to download file: ${response.statusText}`);
      }

      const fileData = await response.arrayBuffer();
      
      // Convert MIME type to file extension if needed
      const format = normalizeFileFormat(args.documentFormat, args.fileName);

      // Validate LlamaParse support
      if (!isLlamaParseSupported(format)) {
        throw new Error(
          `Unsupported file format: ${format}. LlamaParse supports: ${supportedLlamaParseFormats.join(", ").toUpperCase()}`,
        );
      }

      // Process with LlamaParse
      const result = await processWithLlamaParse(
        fileData,
        args.fileName,
        format,
      );
      result.processingTime = Date.now() - startTime;

      console.log(
        `Document processed successfully in ${result.processingTime}ms using LlamaParse`,
      );
      return result;
    } catch (error) {
      console.error(`Document processing failed for ${args.fileName}:`, error);
      throw error;
    }
  },
});

const supportedLlamaParseFormats = [
  "pdf",
  "docx",
  "xlsx",
  "xls",
  "png",
  "jpg",
  "jpeg",
  "tiff",
  "bmp",
  "heic",
];

// MIME type to file extension mapping
const mimeTypeToExtension: Record<string, string> = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/plain": "txt",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/tiff": "tiff",
  "image/bmp": "bmp",
  "image/heic": "heic",
};

/**
 * Normalize file format from MIME type or file extension
 */
function normalizeFileFormat(documentFormat: string, fileName: string): string {
  // If it's a MIME type, convert to extension
  if (documentFormat.includes("/")) {
    const extension = mimeTypeToExtension[documentFormat.toLowerCase()];
    if (extension) {
      return extension;
    }
  }
  
  // If it's already an extension, use it
  if (!documentFormat.includes("/")) {
    return documentFormat.toLowerCase();
  }
  
  // Fallback: extract extension from filename
  const fileExtension = fileName.split('.').pop()?.toLowerCase();
  if (fileExtension) {
    return fileExtension;
  }
  
  // Last resort: return the original format
  return documentFormat.toLowerCase();
}

/**
 * Check if file format is supported by LlamaParse
 */
function isLlamaParseSupported(format: string): boolean {
  return supportedLlamaParseFormats.includes(format.toLowerCase());
}

/**
 * Simplified LlamaParse processing with basic error handling
 */
async function processWithLlamaParse(
  fileData: ArrayBuffer,
  fileName: string,
  format: string,
): Promise<ProcessedDocument> {
  const apiKey = process.env.LLAMA_CLOUD_API_KEY;
  if (!apiKey) {
    throw new Error("LLAMA_CLOUD_API_KEY environment variable is required");
  }

  // Upload file to LlamaParse with retry
  const jobId = await withRetry(async () => {
    const mimeType = getMimeType(format);
    const fileBuffer = Buffer.from(fileData);

    const formData = new FormData();
    const blob = new Blob([fileBuffer], { type: mimeType });
    formData.append("file", blob, fileName);

    const uploadResponse = await fetch(
      "https://api.cloud.llamaindex.ai/api/v1/parsing/upload",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body: formData,
      },
    );

    if (!uploadResponse.ok) {
      throw new Error(`Upload failed: ${uploadResponse.statusText}`);
    }

    const uploadResult = await uploadResponse.json();
    const jobId = uploadResult.id;

    if (!jobId) {
      throw new Error("Upload succeeded but no job ID was returned");
    }

    return jobId;
  }, RETRY_CONFIGS.API_CALL);

  // Poll for completion with simplified logic
  const extractedText = await withRetry(async () => {
    let attempts = 0;
    const maxAttempts = 30; // 5 minutes max
    let jobStatus = "pending";

    while (jobStatus === "pending" && attempts < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 10000));

      const statusResponse = await fetch(
        `https://api.cloud.llamaindex.ai/api/v1/parsing/job/${jobId}`,
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
        },
      );

      if (!statusResponse.ok) {
        throw new Error(`Status check failed: ${statusResponse.statusText}`);
      }

      const statusResult = await statusResponse.json();
      jobStatus = statusResult.status?.toLowerCase() || "unknown";
      attempts++;

      if (jobStatus === "success") {
        break;
      } else if (
        jobStatus === "error" ||
        jobStatus === "failed" ||
        jobStatus === "failure"
      ) {
        throw new Error(
          `Parsing failed: ${statusResult.error || "Unknown error"}`,
        );
      }
    }

    if (jobStatus !== "success") {
      throw new Error(`Parsing timed out after ${attempts} attempts`);
    }

    // Get results
    const resultResponse = await fetch(
      `https://api.cloud.llamaindex.ai/api/v1/parsing/job/${jobId}/result/markdown`,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      },
    );

    if (!resultResponse.ok) {
      throw new Error(`Result retrieval failed: ${resultResponse.statusText}`);
    }

    const resultData = await resultResponse.json();
    return resultData.markdown || "";
  }, RETRY_CONFIGS.API_CALL);

  if (!extractedText) {
    throw new Error("No content extracted from document");
  }

  const wordCount = extractedText
    .split(/\s+/)
    .filter((word: string) => word.length > 0).length;

  return {
    extractedText,
    wordCount,
    processingTime: 0, // Will be set by caller
  };
}

/**
 * Get MIME type for file format
 */
function getMimeType(format: string): string {
  const mimeType = lookup(format);
  return mimeType || "application/octet-stream";
}

export const generateEmbeddingAction = internalAction({
  args: {
    text: v.string(),
  },
  handler: async (ctx, args): Promise<number[]> => {
    const apiKey = process.env.CONVEX_OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("CONVEX_OPENAI_API_KEY environment variable is required");
    }

    return await withRetry(async () => {
      try {
        console.log(
          "Generating embedding for text:",
          args.text.slice(0, 100),
          "...",
        );
        const openai = new OpenAI({ apiKey });

        console.log("Generating embedding with OpenAI API");
        const response = await openai.embeddings.create({
          model: "text-embedding-ada-002",
          input: args.text,
        });

        console.log("Received response from OpenAI API:", response);
        if (!response.data || response.data.length === 0) {
          throw new Error("No embedding data received from OpenAI");
        }

        console.log("Embedding generated successfully");
        return response.data[0].embedding;
      } catch (error) {
        console.error("OpenAI API error in generateEmbeddingAction:", error);
        throw error;
      }
    }, RETRY_CONFIGS.API_CALL);
  },
});