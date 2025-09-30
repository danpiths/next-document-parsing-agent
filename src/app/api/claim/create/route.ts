import { NextRequest, NextResponse } from "next/server";
import { fetchMutation } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";
import { Id } from "../../../../../convex/_generated/dataModel";
import { requireAuth } from "../../../../lib/auth";

// Supported file types for LlamaParse
const SUPPORTED_MIME_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/tiff",
  "image/bmp",
  "image/heic",
];

const SUPPORTED_EXTENSIONS = ["pdf", "doc", "docx", "xls", "xlsx", "txt", "jpg", "jpeg", "png", "gif", "tiff", "bmp", "heic"];

function validateFileType(file: File): void {
  const documentFormat = file.type || "application/octet-stream";
  const fileExtension = file.name.split('.').pop()?.toLowerCase();
  
  const isMimeTypeSupported = SUPPORTED_MIME_TYPES.includes(documentFormat);
  const isExtensionSupported = fileExtension && SUPPORTED_EXTENSIONS.includes(fileExtension);
  
  if (!isMimeTypeSupported && !isExtensionSupported) {
    throw new Error(`Unsupported file type: ${documentFormat} (${file.name}). Supported types: PDF, DOCX, XLSX, XLS, PNG, JPG, JPEG, TIFF, BMP, HEIC`);
  }
}

export async function POST(request: NextRequest) {
  try {
    // Verify user authentication
    const authenticatedUser = await requireAuth(request.headers);
    
    // Parse FormData for file uploads
    const formData = await request.formData();
    
    const title = formData.get("title") as string;
    const description = formData.get("description") as string;
    // Use the authenticated user's ID instead of requiring it in the form
    const userId = authenticatedUser._id;

    if (!title || !description) {
      return NextResponse.json(
        { error: "Title and description are required" },
        { status: 400 }
      );
    }

    if (description.length < 50) {
      return NextResponse.json(
        { error: "Description must be at least 50 characters long" },
        { status: 400 }
      );
    }

    // Create claim using the new public function with authenticated user's ID
    const claimId = await fetchMutation(api.claims.createClaimWithUserId, {
      title,
      description,
      userId: userId,
    });

    // Process uploaded files
    let documentIds: Id<"documents">[] = [];
    const files: File[] = [];
    
    // Extract all files from FormData
    for (const [key, value] of formData.entries()) {
      if (key.startsWith("file") && value instanceof File) {
        files.push(value);
      }
    }

    if (files.length > 0) {
      // Upload files to storage and create document records
      const uploadPromises = files.map(async (file) => {
        // Validate file type
        validateFileType(file);
        
        // Generate upload URL using public function
        const uploadUrl = await fetchMutation(api.documents.generateUploadUrlPublic, {});
        
        // Upload file to Convex storage
        const uploadResponse = await fetch(uploadUrl, {
          method: "POST",
          body: file,
        });

        if (!uploadResponse.ok) {
          throw new Error(`Failed to upload file: ${file.name}`);
        }

        const { storageId } = await uploadResponse.json();

        // Determine document format from file type
        const documentFormat = file.type || "application/octet-stream";

        return {
          claimId,
          fileName: file.name,
          fileType: "claim" as const,
          storageId,
          documentFormat,
          fileSize: file.size,
          contentType: file.type,
        };
      });

      const uploadedDocuments = await Promise.all(uploadPromises);

      // Save documents using the new public function with authenticated user's ID
      const result = await fetchMutation(api.documents.saveDocumentsWithUserId, {
        documents: uploadedDocuments,
        userId: userId,
      });
      documentIds = result.documentIds;
    }

    return NextResponse.json({ 
      success: true, 
      claimId,
      documentIds,
      filesUploaded: files.length
    });
  } catch (error) {
    console.error("Claim creation error:", error);
    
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
        error: error instanceof Error ? error.message : "Claim creation failed" 
      },
      { status: 500 }
    );
  }
}
