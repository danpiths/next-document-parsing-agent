import { NextRequest, NextResponse } from "next/server";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";
import { requireAdminAuth } from "../../../../lib/auth";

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
    // Verify admin authentication
    await requireAdminAuth(request.headers);
    
    // Parse FormData for file uploads
    const formData = await request.formData();
    
    const targetUserEmail = formData.get("targetUserEmail") as string;

    if (!targetUserEmail) {
      return NextResponse.json(
        { error: "Target user email is required" },
        { status: 400 }
      );
    }

    // Find the user by email
    const targetUser = await fetchQuery(api.users.getUserByEmail, { 
      email: targetUserEmail 
    });

    if (!targetUser) {
      return NextResponse.json(
        { error: `User not found with email: ${targetUserEmail}` },
        { status: 404 }
      );
    }

    // Process uploaded files
    const files: File[] = [];
    
    // Extract all files from FormData
    for (const [key, value] of formData.entries()) {
      if (key.startsWith("file") && value instanceof File) {
        files.push(value);
      }
    }

    if (files.length === 0) {
      return NextResponse.json(
        { error: "At least one file is required" },
        { status: 400 }
      );
    }

    // Upload files to storage and create document records
    const uploadPromises = files.map(async (file) => {
      // Validate file type
      validateFileType(file);
      
        // Generate upload URL using public function
        const uploadUrl = await fetchMutation(api.documents.generatePolicyUploadUrlPublic, {});
      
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
        fileName: file.name,
        storageId,
        documentFormat,
        fileSize: file.size,
        contentType: file.type,
      };
    });

    const uploadedDocuments = await Promise.all(uploadPromises);

    // Save policy documents using the new public function with userId
    const result = await fetchMutation(api.documents.savePolicyDocumentsWithUserId, {
      targetUserId: targetUser._id,
      documents: uploadedDocuments,
    });

    return NextResponse.json({ 
      success: true, 
      documentIds: result.documentIds,
      filesUploaded: files.length,
      targetUser: {
        email: targetUser.email,
        name: targetUser.name,
        id: targetUser._id
      }
    });
  } catch (error) {
    console.error("Policy upload error:", error);
    
    // Handle authentication errors with appropriate status codes
    if (error instanceof Error) {
      if (error.message.includes("Authentication token required") || 
          error.message.includes("Invalid or expired")) {
        return NextResponse.json(
          { error: error.message },
          { status: 401 }
        );
      }
      if (error.message.includes("Admin access required")) {
        return NextResponse.json(
          { error: error.message },
          { status: 403 }
        );
      }
    }
    
    return NextResponse.json(
      { 
        error: error instanceof Error ? error.message : "Policy upload failed" 
      },
      { status: 500 }
    );
  }
}
