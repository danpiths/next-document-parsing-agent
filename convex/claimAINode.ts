"use node";

import { v } from "convex/values";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import { action, internalAction } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { ChunkSearchResult } from "./documents";
import {
  claimAnalysisValidator,
  claimClassificationValidator,
  coverageAnalysisValidator,
  documentationReviewValidator,
  eligibilityCheckValidator,
  evidenceExtractionValidator,
  riskAssessmentValidator,
} from "./schema";
import { buildXMLPrompt, callAIWithOptimalModel } from "./utils/ai";
import { parseUnknownError } from "./utils/error";
import {
  executeWithTracing,
  generateRetrievalId,
  generateSpanId,
  generateTraceId,
  logAnalysisError,
  logAnalysisProgress,
} from "./utils/maxim";

/**
 * Claim Analysis AI Functions
 * Comprehensive claim processing with intelligent model selection
 * Implements parallel processing with real-time updates
 */

// Type definitions
type CoverageAnalysis = typeof coverageAnalysisValidator.type;
type EligibilityCheck = typeof eligibilityCheckValidator.type;
type DocumentationReview = typeof documentationReviewValidator.type;
type RiskAssessment = typeof riskAssessmentValidator.type;
type EvidenceExtraction = typeof evidenceExtractionValidator.type;
type ClaimClassification = typeof claimClassificationValidator.type;

// Enhanced Zod schemas for structured claim analysis outputs
const claimClassificationSchema: z.ZodType<ClaimClassification> = z.object({
  claimType: z.string(),
  primaryCategory: z.string(),
  subCategories: z.array(z.string()),
  complexity: z.enum(["low", "medium", "high"]),
  confidence: z.number().min(0).max(1),
  reasoning: z.string(),
});

const coverageAnalysisSchema: z.ZodType<CoverageAnalysis> = z.object({
  applicable: z.boolean(),
  coverageType: z.string(),
  coverageAmount: z.number().nullable(),
  deductible: z.number().nullable(),
  coveredPerils: z.array(z.string()),
  exclusions: z.array(z.string()),
  policyLimits: z
    .object({
      annual: z.number().nullable(),
      perIncident: z.number().nullable(),
    })
    .nullable(),
  reasoning: z.string(),
});

const eligibilityCheckSchema: z.ZodType<EligibilityCheck> = z.object({
  meets_criteria: z.boolean(),
  missing_requirements: z.array(z.string()),
  policy_active: z.boolean(),
  premium_current: z.boolean(),
  notification_timely: z.boolean(),
  jurisdictional_compliance: z.boolean(),
  reasoning: z.string(),
});

const documentationReviewSchema: z.ZodType<DocumentationReview> = z.object({
  complete: z.boolean(),
  missing_documents: z.array(z.string()),
  quality_score: z.number().min(0).max(1),
  document_types_found: z.array(z.string()),
  authenticity_flags: z.array(z.string()),
  consistency_score: z.number().min(0).max(1),
  reasoning: z.string(),
});

const riskAssessmentSchema: z.ZodType<RiskAssessment> = z.object({
  fraud_indicators: z.array(z.string()),
  risk_level: z.enum(["low", "medium", "high"]),
  requires_investigation: z.boolean(),
  financial_risk_score: z.number().min(0).max(1),
  behavioral_flags: z.array(z.string()),
  pattern_analysis: z.string(),
  reasoning: z.string(),
});

const evidenceExtractionSchema: z.ZodType<EvidenceExtraction> = z.object({
  supporting_policy_sections: z.array(z.string()),
  relevant_claim_details: z.array(z.string()),
  key_facts: z.array(z.string()),
  regulatory_considerations: z.array(z.string()),
  precedent_cases: z.array(z.string()),
  reasoning: z.string(),
});

const finalDecisionSchema = z.object({
  decision: z.enum(["approved", "denied", "requires_review"]),
  confidence: z.number().min(0).max(1),
  reasoning: z.string(),
  recommendations: z.array(z.string()),
  conditions: z.array(z.string()),
  next_steps: z.array(z.string()),
  estimated_settlement: z.string().nullable(),
  processing_notes: z.string(),
});

// Additional AI Processor mutations

/**
 * Main claim analysis orchestrator with intelligent parallel processing
 */
export const analyzeClaimAction = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    return executeWithTracing(async (maximInstance) => {
      const traceId = generateTraceId(args.claimId);

      try {
        console.log(
          `🔍 Starting enhanced claim analysis for claim ${args.claimId}`,
        );

        // Fetch comprehensive claim data first
        const claimData = await ctx.runQuery(
          internal.claims.getClaimWithoutAuth,
          { claimId: args.claimId },
        );
        if (!claimData) {
          throw new Error("Claim not found");
        }

        // Initialize Maxim tracing if available
        if (maximInstance) {
          // Create main trace for claim analysis
          const trace = maximInstance.logger.trace({
            id: traceId,
            name: `Claim Analysis: ${claimData.title}`,
            tags: {
              userId: claimData.userId,
            },
          });

          // Set trace input
          trace.input(`Claim Analysis Request:
Title: ${claimData.title}
Description: ${claimData.description}`);

          // Collect all claim documents for this claim and all policy documents for the user, with resolved URLs
          const allDocsWithUrls = await ctx.runQuery(
            internal.documents.getClaimAndUserPolicyDocsWithUrls,
            {
              claimId: args.claimId,
              userId: claimData.userId,
            },
          );

          allDocsWithUrls.forEach((doc) => {
            trace.addAttachment({
              id: doc._id,
              type: "url",
              url: doc.url ?? "",
              name: doc.fileName,
              mimeType: doc.contentType,
              size: doc.fileSize,
              tags: {
                documentType: doc.fileType,
                userId: doc.userId,
                ...(doc.claimId ? { claimId: doc.claimId } : {}),
              },
              metadata: {
                ...(doc.embeddingProgress
                  ? {
                      embeddingProgress: JSON.stringify(
                        doc.embeddingProgress,
                        null,
                        2,
                      ),
                    }
                  : {}),
                ...(doc.extractedText
                  ? { extractedText: doc.extractedText }
                  : {}),
                ...(doc.embeddingStatus
                  ? { embeddingStatus: doc.embeddingStatus }
                  : {}),
                ...(doc.embeddingError
                  ? { embeddingError: doc.embeddingError }
                  : {}),
              },
            });
          });

          // Log analysis start event
          await logAnalysisProgress(
            maximInstance.logger,
            traceId,
            "started",
            args.claimId,
          );
        }

        // Initialize analysis progress tracking
        await ctx.runMutation(internal.claimAI.updateAnalysisProgress, {
          claimId: args.claimId,
          stage: "initializing",
        });

        if (maximInstance) {
          await logAnalysisProgress(
            maximInstance.logger,
            traceId,
            "initializing",
            args.claimId,
          );
        }

        // Execute parallel analysis via scheduler and return immediately
        await ctx.scheduler.runAfter(
          0,
          internal.claimAINode.executeParallelAnalysis,
          {
            claimId: args.claimId,
          },
        );

        console.log(
          `✅ Enhanced claim analysis scheduled for claim ${args.claimId}`,
        );
      } catch (error) {
        console.error(
          `Enhanced claim analysis failed for claim ${args.claimId}:`,
          error,
        );

        // Log error to Maxim
        if (maximInstance) {
          await logAnalysisError(
            maximInstance.logger,
            traceId,
            error,
            args.claimId,
            "analyzeClaimAction",
            {
              stage: "main_analysis",
            },
          );

          maximInstance.logger.traceOutput(
            traceId,
            `Claim analysis failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          maximInstance.logger.traceEnd(traceId);
        }

        // Update progress to failed state with detailed error
        await ctx.runMutation(internal.claimAI.updateAnalysisProgress, {
          claimId: args.claimId,
          stage: "failed",
          errors: [parseUnknownError(error)],
        });

        throw error; // Re-throw to maintain original error behavior
      }
    });
  },
});

/**
 * Execute parallel analysis components using optimal models
 */
export const executeParallelAnalysis = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    return executeWithTracing(async (maximInstance) => {
      const startTime = Date.now();
      const traceId = generateTraceId(args.claimId);

      const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
        claimId: args.claimId,
      });
      if (!claim) {
        throw new Error("Claim not found");
      }

      try {
        // Update to parallel processing stage
        await ctx.runMutation(internal.claimAI.updateAnalysisProgress, {
          claimId: args.claimId,
          stage: "classifying",
        });

        if (maximInstance) {
          await logAnalysisProgress(
            maximInstance.logger,
            traceId,
            "parallel_processing_started",
            args.claimId,
          );
        }

        // Create spans for each parallel analysis component
        const spans = maximInstance
          ? {
              classification: maximInstance.logger.traceSpan(traceId, {
                id: generateSpanId(args.claimId, "classification"),
                name: "Claim Classification",
                tags: { component: "classification", complexity: "medium" },
              }),
              coverage: maximInstance.logger.traceSpan(traceId, {
                id: generateSpanId(args.claimId, "coverageAnalysis"),
                name: "Coverage Analysis",
                tags: { component: "coverage", complexity: "high" },
              }),
              eligibility: maximInstance.logger.traceSpan(traceId, {
                id: generateSpanId(args.claimId, "eligibilityCheck"),
                name: "Eligibility Check",
                tags: { component: "eligibility", complexity: "medium" },
              }),
              documentation: maximInstance.logger.traceSpan(traceId, {
                id: generateSpanId(args.claimId, "documentationReview"),
                name: "Documentation Review",
                tags: { component: "documentation", complexity: "medium" },
              }),
              risk: maximInstance.logger.traceSpan(traceId, {
                id: generateSpanId(args.claimId, "riskAssessment"),
                name: "Risk Assessment",
                tags: { component: "risk", complexity: "high" },
              }),
            }
          : null;

        // maximInstance?.logger.flush();

        // Launch parallel analysis tasks with optimal model selection
        const analysisPromises = [
          // 1. Claim Classification - Medium complexity, reasoning required
          ctx.runAction(internal.claimAINode.performClaimClassification, {
            claimId: args.claimId,
          }),

          // 2. Coverage Analysis - High complexity, detailed reasoning
          ctx.runAction(internal.claimAINode.performCoverageAnalysis, {
            claimId: args.claimId,
          }),

          // 3. Eligibility Check - Medium complexity
          ctx.runAction(internal.claimAINode.performEligibilityCheck, {
            claimId: args.claimId,
          }),

          // 4. Documentation Review - Medium complexity with document analysis
          ctx.runAction(internal.claimAINode.performDocumentationReview, {
            claimId: args.claimId,
          }),

          // 5. Risk Assessment - High complexity, fraud detection
          ctx.runAction(internal.claimAINode.performRiskAssessment, {
            claimId: args.claimId,
          }),
        ];

        // Wait for all parallel analyses to complete
        await Promise.all(analysisPromises);

        // End parallel analysis spans
        if (spans) {
          Object.values(spans).forEach((span) => span.end());
        }

        if (maximInstance) {
          await logAnalysisProgress(
            maximInstance.logger,
            traceId,
            "parallel_processing_completed",
            args.claimId,
          );
        }

        // Evidence extraction depends on other analyses; update stage and schedule next step
        await ctx.runMutation(internal.claimAI.updateAnalysisProgress, {
          claimId: args.claimId,
          stage: "evidence_extraction",
        });

        await ctx.scheduler.runAfter(
          0,
          internal.claimAINode.performEvidenceExtraction,
          { claimId: args.claimId },
        );

        console.log(
          `✅ Parallel analysis completed for claim ${args.claimId}; scheduled evidence extraction`,
        );
      } catch (error) {
        console.error(
          `Parallel analysis failed for claim ${args.claimId}:`,
          error,
        );

        if (maximInstance) {
          await logAnalysisError(
            maximInstance.logger,
            traceId,
            error,
            args.claimId,
            "executeParallelAnalysis",
            {
              stage: "parallel_processing",
              processingTimeMs: Date.now() - startTime,
            },
          );
        }

        await ctx.runMutation(internal.claimAI.updateAnalysisProgress, {
          claimId: args.claimId,
          stage: "failed",
          errors: [parseUnknownError(error)],
        });

        throw error;
      }
    });
  },
});

/**
 * Finalize claim analysis: persist final decision, update progress, processing time, and close trace
 */
export const finalizeClaimAnalysis = internalAction({
  args: {
    claimId: v.id("claims"),
    finalDecision: v.object({
      decision: claimAnalysisValidator.fields.decision,
      confidence: claimAnalysisValidator.fields.confidence,
      recommendations: claimAnalysisValidator.fields.recommendations,
      reasoning: claimAnalysisValidator.fields.reasoning,
    }),
  },
  handler: async (ctx, args) => {
    return executeWithTracing(async (maximInstance) => {
      const traceId = generateTraceId(args.claimId);

      // Store complete analysis results
      await ctx.runMutation(internal.claimAI.storeFinalAnalysis, {
        claimId: args.claimId,
        finalAnalysis: args.finalDecision,
      });

      // Mark completed
      await ctx.runMutation(internal.claimAI.updateAnalysisProgress, {
        claimId: args.claimId,
        stage: "completed",
      });

      // Compute processing time if we have a start timestamp
      const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
        claimId: args.claimId,
      });
      const startedAt = claim?.analysis?.analysisProgress?.startedAt;
      if (typeof startedAt === "number") {
        await ctx.runMutation(internal.claimAI.updateFinalProcessingTime, {
          claimId: args.claimId,
          processingTime: Date.now() - startedAt,
        });
      }

      if (maximInstance) {
        // Load full analysis and output it to the trace
        const updatedClaim = await ctx.runQuery(
          internal.claims.getClaimWithoutAuth,
          { claimId: args.claimId },
        );
        const fullAnalysis = updatedClaim?.analysis ?? {};
        maximInstance.logger.traceOutput(
          traceId,
          JSON.stringify(fullAnalysis, null, 2),
        );

        await logAnalysisProgress(
          maximInstance.logger,
          traceId,
          "completed",
          args.claimId,
        );
        maximInstance.logger.traceEnd(traceId);
      }
    });
  },
});

/**
 * Enhanced claim classification using optimal model selection
 */
export const performClaimClassification = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    try {
      const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
        claimId: args.claimId,
      });
      if (!claim) {
        throw new Error("Claim for classification not found");
      }

      const role =
        "an expert insurance claims classifier with 20+ years of experience in various insurance domains including auto, property, health, liability, and specialty coverage";

      const instructions = `
			Analyze the provided claim information and classify it comprehensively. Your analysis should be thorough and consider all aspects of the claim that might affect processing, coverage, and risk assessment.

            Classification Requirements:
            1. Determine the specific claim type (auto, property, health, liability, etc.)
            2. Identify the primary category within that type
            3. List relevant sub-categories that apply
            4. Assess the complexity level based on factors like:
            - Number of parties involved
            - Potential coverage disputes
            - Documentation requirements
            - Legal complexity
            - Investigation needs
            5. Identify risk factors that require special attention
            6. Specify required documentation for proper processing

            Be precise and thorough in your analysis as this classification will guide the entire claims process.
            `;

      // Get specialized chunks for classification analysis
      const specializedChunks = await ctx.runAction(
        internal.claimAINode.getSpecializedChunks,
        {
          query: `${role}\n${instructions}\n${claim.title}\n${claim.description}`,
          claimId: args.claimId,
          userId: claim.userId,
          componentName: "classification",
        },
      );

      const prompt = buildXMLPrompt({
        role,
        instructions,
        context: `
				CLAIM DETAILS:
				- Description: ${claim.description}
				`,
        documents: [
          ...specializedChunks.policyChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
          ...specializedChunks.claimChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
        ],
        thinking: true,
        question: `
				Based on all available information, provide a comprehensive classification of this insurance claim.
				Consider the claim description, amount, timing, and any supporting documentation.
				`,
      });

      const result = await callAIWithOptimalModel({
        prompt,
        schema: claimClassificationSchema,
        systemMessage:
          "You are an expert insurance claims classifier. Provide accurate, detailed classifications that will guide claim processing decisions.",
        temperature: 0.1,
        maxTokens: 8_000,
        // Maxim tracing context
        claimId: args.claimId,
        spanId: generateSpanId(args.claimId, "classification"),
        generationName: "Claim Classification Analysis",
        componentName: "classification",
      });

      // Store component result
      await ctx.runMutation(internal.claimAI.updateAnalysisComponent, {
        claimId: args.claimId,
        data: {
          classification: result.content,
        },
      });

      console.log(
        `✅ Claim classification completed for claim ${args.claimId}: ${result.content.claimType} (${result.content.complexity} complexity)`,
      );

      return result.content;
    } catch (error) {
      console.error(
        `Claim classification failed for claim ${args.claimId}:`,
        error,
      );
      throw error;
    }
  },
});

/**
 * Enhanced coverage analysis using high-complexity model
 */
export const performCoverageAnalysis = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    try {
      const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
        claimId: args.claimId,
      });
      if (!claim) {
        throw new Error("Claim for coverage analysis not found");
      }

      const role =
        "a senior coverage specialist with deep expertise in policy interpretation, coverage analysis, and insurance law";

      const instructions = `
			Conduct a comprehensive coverage analysis for this insurance claim. Your analysis must be thorough and precise as it will directly impact claim decisions and potential payouts.

            Analysis Requirements:
            1. Determine if this claim is covered under the policy
            2. Identify the specific type of coverage that applies
            3. Calculate or identify coverage amounts and limits
            4. Determine applicable deductibles
            5. List all covered perils relevant to this claim
            6. Identify any exclusions that might apply
            7. Note any policy limits that could affect the claim
            8. Provide detailed reasoning for your coverage determination

            Pay special attention to:
            - Policy language and definitions
            - Exclusions and limitations
            - Coverage triggers and conditions
            - Sub-limits and special conditions
            - Coordination with other coverage
            `;

      // Get specialized chunks for coverage analysis
      const specializedChunks = await ctx.runAction(
        internal.claimAINode.getSpecializedChunks,
        {
          query: `${role}\n${instructions}\n${claim.title}\n${claim.description}`,
          claimId: args.claimId,
          userId: claim.userId,
          componentName: "coverageAnalysis",
        },
      );

      const prompt = buildXMLPrompt({
        role,
        instructions,
        context: `
				CLAIM DETAILS:
				- Description: ${claim.description}
				`,
        documents: [
          ...specializedChunks.policyChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
          ...specializedChunks.claimChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
        ],
        thinking: true,
        question: `
				Based on the policy documents and claim information, provide a comprehensive coverage analysis.
				Determine coverage applicability, limits, exclusions, and provide detailed reasoning.
				`,
      });

      const result = await callAIWithOptimalModel<CoverageAnalysis>({
        prompt,
        schema: coverageAnalysisSchema,
        systemMessage:
          "You are a senior insurance coverage specialist. Provide thorough, accurate coverage analyses that consider all policy provisions and legal requirements.",
        temperature: 0.05, // Very low for consistency in coverage decisions
        maxTokens: 10_000,
        // Maxim tracing context
        claimId: args.claimId,
        spanId: generateSpanId(args.claimId, "coverageAnalysis"),
        generationName: "Coverage Analysis",
        componentName: "coverageAnalysis",
      });

      // Store component result
      await ctx.runMutation(internal.claimAI.updateAnalysisComponent, {
        claimId: args.claimId,
        data: {
          coverageAnalysis: result.content,
        },
      });

      console.log(
        `✅ Coverage analysis completed for claim ${args.claimId}: ${result.content.applicable ? "Covered" : "Not covered"}`,
      );

      return result.content;
    } catch (error) {
      console.error(
        `Coverage analysis failed for claim ${args.claimId}:`,
        error,
      );
      throw error;
    }
  },
});

// Enhanced eligibility check with specialized chunk retrieval
export const performEligibilityCheck = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    try {
      const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
        claimId: args.claimId,
      });
      if (!claim) {
        throw new Error("Claim for eligibility analysis not found");
      }

      const role =
        "an expert insurance eligibility specialist with deep knowledge of policy requirements, premium statuses, and regulatory compliance";

      const instructions = `
			Conduct a comprehensive eligibility assessment for this insurance claim. Your analysis must verify all prerequisites for claim processing and coverage.

            Eligibility Assessment Requirements:
            1. Verify policy is active and in good standing
            2. Confirm premium payments are current
            3. Check if claim notification was timely per policy terms
            4. Validate jurisdictional compliance and regulations
            5. Identify any missing requirements or documentation
            6. Assess overall eligibility criteria compliance

            Focus Areas:
            - Policy effective dates and coverage periods
            - Premium payment history and status
            - Notification timing requirements
            - Geographic/jurisdictional limitations
            - Special conditions or endorsements
            - Regulatory compliance requirements
            - Grace periods and reinstatement provisions
            `;

      // Get specialized chunks for eligibility analysis
      const specializedChunks = await ctx.runAction(
        internal.claimAINode.getSpecializedChunks,
        {
          query: `${role}\n${instructions}\n${claim.title}\n${claim.description}`,
          claimId: args.claimId,
          userId: claim.userId,
          componentName: "eligibilityCheck",
        },
      );

      const prompt = buildXMLPrompt({
        role,
        instructions,
        context: `
				CLAIM DETAILS:
				- Description: ${claim.description}
				`,
        documents: [
          ...specializedChunks.policyChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
          ...specializedChunks.claimChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
        ],
        thinking: true,
        question: `
				Based on the policy documents and claim information, conduct a thorough eligibility assessment.
				Determine if all criteria are met for claim processing and identify any deficiencies.
				`,
      });

      const result = await callAIWithOptimalModel<EligibilityCheck>({
        prompt,
        schema: eligibilityCheckSchema,
        systemMessage:
          "You are an expert insurance eligibility specialist. Provide thorough, accurate eligibility assessments that ensure regulatory compliance.",
        temperature: 0.1,
        maxTokens: 8_000,
        // Maxim tracing context
        claimId: args.claimId,
        spanId: generateSpanId(args.claimId, "eligibilityCheck"),
        generationName: "Eligibility Check Analysis",
        componentName: "eligibilityCheck",
      });

      // Store component result
      await ctx.runMutation(internal.claimAI.updateAnalysisComponent, {
        claimId: args.claimId,
        data: {
          eligibilityCheck: result.content,
        },
      });

      console.log(
        `✅ Eligibility check completed for claim ${args.claimId}: ${result.content.meets_criteria ? "Eligible" : "Not eligible"}`,
      );

      return result.content;
    } catch (error) {
      console.error(
        `Eligibility check failed for claim ${args.claimId}:`,
        error,
      );
      throw error;
    }
  },
});

export const performDocumentationReview = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    try {
      const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
        claimId: args.claimId,
      });
      if (!claim) {
        throw new Error("Claim for documentation review not found");
      }

      const role =
        "an expert insurance documentation specialist with expertise in evidence assessment, document authentication, and completeness verification";

      const instructions = `
			Conduct a comprehensive documentation review for this insurance claim. Your analysis must assess completeness, quality, authenticity, and consistency of all provided documentation.

            Documentation Review Requirements:
            1. Assess completeness of required documentation
            2. Evaluate quality and readability of documents
            3. Identify missing critical documents
            4. Check for authenticity indicators and red flags
            5. Analyze consistency across documents
            6. Categorize document types found
            7. Flag any suspicious or questionable elements

            Assessment Criteria:
            - Required vs. provided documentation
            - Document clarity and legibility
            - Consistency of information across documents
            - Timeliness of document creation/submission
            - Authenticity indicators (signatures, dates, formats)
            - Completeness of forms and applications
            - Supporting evidence adequacy
            `;

      // Get specialized chunks for documentation analysis
      const specializedChunks = await ctx.runAction(
        internal.claimAINode.getSpecializedChunks,
        {
          query: `${role}\n${instructions}\n${claim.title}\n${claim.description}`,
          claimId: args.claimId,
          userId: claim.userId,
          componentName: "documentationReview",
        },
      );

      const prompt = buildXMLPrompt({
        role,
        instructions,
        context: `
				CLAIM DETAILS:
				- Description: ${claim.description}
				`,
        documents: [
          ...specializedChunks.policyChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
          ...specializedChunks.claimChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
        ],
        thinking: true,
        question: `
				Based on the provided documentation and policy requirements, conduct a thorough documentation review.
				Assess completeness, quality, authenticity, and consistency. Identify any missing or problematic elements.
				`,
      });

      const result = await callAIWithOptimalModel<DocumentationReview>({
        prompt,
        schema: documentationReviewSchema,
        systemMessage:
          "You are an expert insurance documentation specialist. Provide thorough, accurate documentation assessments that ensure claim integrity.",
        temperature: 0.1,
        maxTokens: 8_000,
        // Maxim tracing context
        claimId: args.claimId,
        spanId: generateSpanId(args.claimId, "documentationReview"),
        generationName: "Documentation Review Analysis",
        componentName: "documentationReview",
      });

      // Store component result
      await ctx.runMutation(internal.claimAI.updateAnalysisComponent, {
        claimId: args.claimId,
        data: {
          documentationReview: result.content,
        },
      });

      console.log(
        `✅ Documentation review completed for claim ${args.claimId}: ${result.content.complete ? "Complete" : "Incomplete"} (Quality: ${result.content.quality_score})`,
      );

      return result.content;
    } catch (error) {
      console.error(
        `Documentation review failed for claim ${args.claimId}:`,
        error,
      );
      throw error;
    }
  },
});

export const performRiskAssessment = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    try {
      const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
        claimId: args.claimId,
      });
      if (!claim) {
        throw new Error("Claim for risk assessment not found");
      }

      const role =
        "an expert insurance fraud investigator and risk analyst with 15+ years of experience in detecting fraud patterns, assessing financial risks, and identifying suspicious behaviors";

      const instructions = `
    		Conduct a comprehensive risk assessment and fraud analysis for this insurance claim. Your analysis must identify potential fraud indicators, assess financial risks, and determine investigation requirements.

    		Risk Assessment Requirements:
    		1. Identify potential fraud indicators and red flags
    		2. Assess overall risk level (low, medium, high)
    		3. Determine if investigation is required
    		4. Calculate financial risk score (0.0 to 1.0)
    		5. Flag behavioral anomalies or patterns
    		6. Analyze claim patterns against known fraud schemes
    		7. Evaluate consistency and plausibility of claim details

    		Fraud Detection Focus Areas:
    		- Timeline inconsistencies or suspicious timing
    		- Claim amount disproportionate to circumstances
    		- Missing or altered documentation
    		- Inconsistent statements or information
    		- Previous claim history patterns
    		- Unusual circumstances or coincidences
    		- Documentation quality and authenticity
    		- Behavioral red flags in communication
    		- Geographic or temporal anomalies
    		`;

      // Get specialized chunks for risk analysis
      const specializedChunks = await ctx.runAction(
        internal.claimAINode.getSpecializedChunks,
        {
          query: `${role}\n${instructions}\n${claim.title}\n${claim.description}`,
          claimId: args.claimId,
          userId: claim.userId,
          componentName: "riskAssessment",
        },
      );

      const prompt = buildXMLPrompt({
        role,
        instructions,
        context: `
				CLAIM DETAILS:
				- Description: ${claim.description}
				`,
        documents: [
          ...specializedChunks.policyChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
          ...specializedChunks.claimChunks.map((chunk) => ({
            title: chunk.title,
            content: chunk.content,
          })),
        ],
        thinking: true,
        question: `
				Based on all available information, conduct a thorough risk assessment and fraud analysis.
				Identify any red flags, assess the overall risk level, and determine if investigation is needed.
				`,
      });

      const result = await callAIWithOptimalModel<RiskAssessment>({
        prompt,
        schema: riskAssessmentSchema,
        systemMessage:
          "You are an expert insurance fraud investigator and risk analyst. Provide thorough, accurate risk assessments that protect against fraud while ensuring legitimate claims are processed fairly.",
        temperature: 0.05, // Very low for consistency in risk decisions
        maxTokens: 10_000,
        // Maxim tracing context
        claimId: args.claimId,
        spanId: generateSpanId(args.claimId, "riskAssessment"),
        generationName: "Risk Assessment Analysis",
        componentName: "riskAssessment",
      });

      // Store component result
      await ctx.runMutation(internal.claimAI.updateAnalysisComponent, {
        claimId: args.claimId,
        data: {
          riskAssessment: result.content,
        },
      });

      console.log(
        `✅ Risk assessment completed for claim ${args.claimId}: ${result.content.risk_level} risk (Score: ${result.content.financial_risk_score})`,
      );

      return result.content;
    } catch (error) {
      console.error(`Risk assessment failed for claim ${args.claimId}:`, error);
      throw error;
    }
  },
});

export const performEvidenceExtraction = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    return executeWithTracing(async (maximInstance) => {
      try {
        const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
          claimId: args.claimId,
        });
        if (!claim) {
          throw new Error("Claim for evidence extraction not found");
        }

        const role =
          "an expert legal and insurance evidence specialist with deep knowledge of policy interpretation, regulatory requirements, and precedent analysis";

        const instructions = `
    		Conduct comprehensive evidence extraction and legal analysis for this insurance claim. Your analysis must identify supporting policy sections, extract key facts, and assess regulatory considerations.

    		Evidence Extraction Requirements:
    		1. Identify specific policy sections that support or challenge the claim
    		2. Extract and organize relevant claim details and facts
    		3. Identify key facts that influence the claim decision
    		4. Assess regulatory considerations and compliance requirements
    		5. Research and reference relevant precedent cases or similar situations
    		6. Provide detailed reasoning for evidence assessment

    		Analysis Focus Areas:
    		- Policy language and interpretation
    		- Regulatory and legal requirements
    		- Supporting and contradicting evidence
    		- Industry standards and best practices
    		- Precedent cases and similar claim outcomes
    		- Documentation completeness and reliability
    		- Expert opinions and technical assessments
    		`;

        const analysis = claim.analysis;
        if (
          !analysis?.classification ||
          !analysis?.coverageAnalysis ||
          !analysis?.eligibilityCheck ||
          !analysis?.documentationReview ||
          !analysis?.riskAssessment
        ) {
          throw new Error(
            `Missing required analysis components for evidence extraction on claim ${args.claimId}`,
          );
        }

        const traceId = generateTraceId(args.claimId);
        // Create span for evidence extraction
        const evidenceSpan = maximInstance
          ? maximInstance.logger.traceSpan(traceId, {
              id: generateSpanId(args.claimId, "evidenceExtraction"),
              name: "Evidence Extraction",
              tags: {
                component: "evidenceExtraction",
                complexity: "high",
                dependency: "requires_all_analyses",
              },
            })
          : null;

        // Get specialized chunks for evidence extraction
        const specializedChunks = await ctx.runAction(
          internal.claimAINode.getSpecializedChunks,
          {
            query: `${role}\n${instructions}\n${claim.title}\n${claim.description}`,
            claimId: args.claimId,
            userId: claim.userId,
            componentName: "evidenceExtraction",
          },
        );

        const prompt = buildXMLPrompt({
          role,
          instructions,
          context: `
				CLAIM INFORMATION:
				- Claim Description: ${claim.description}

				PREVIOUS ANALYSIS RESULTS:
				1. Classification: ${JSON.stringify(claim.analysis?.classification, null, 2)}
				2. Coverage Analysis: ${JSON.stringify(claim.analysis?.coverageAnalysis, null, 2)}
				3. Eligibility Check: ${JSON.stringify(claim.analysis?.eligibilityCheck, null, 2)}
				4. Documentation Review: ${JSON.stringify(claim.analysis?.documentationReview, null, 2)}
				5. Risk Assessment: ${JSON.stringify(claim.analysis?.riskAssessment, null, 2)}
				`,
          documents: [
            ...specializedChunks.policyChunks.map((chunk) => ({
              title: chunk.title,
              content: chunk.content,
            })),
            ...specializedChunks.claimChunks.map((chunk) => ({
              title: chunk.title,
              content: chunk.content,
            })),
          ],
          thinking: true,
          question: `
				Based on all available evidence and previous analysis results, extract and organize key evidence supporting the claim decision.
				Identify policy sections, key facts, regulatory considerations, and any relevant precedents.
				`,
        });

        const result = await callAIWithOptimalModel<EvidenceExtraction>({
          prompt,
          schema: evidenceExtractionSchema,
          systemMessage:
            "You are an expert legal and insurance evidence specialist. Provide thorough, accurate evidence extraction that supports sound claim decisions.",
          temperature: 0.1,
          maxTokens: 10_000,
          // Maxim tracing context
          claimId: args.claimId,
          spanId: generateSpanId(args.claimId, "evidenceExtraction"),
          generationName: "Evidence Extraction Analysis",
          componentName: "evidenceExtraction",
        });

        // Store component result
        await ctx.runMutation(internal.claimAI.updateAnalysisComponent, {
          claimId: args.claimId,
          data: {
            evidenceExtraction: result.content,
          },
        });

        console.log(
          `✅ Evidence extraction completed for claim ${args.claimId}: ${result.content.key_facts.length} key facts identified`,
        );

        if (evidenceSpan) {
          evidenceSpan.addMetadata({
            keyFacts: result.content.key_facts.length,
            policySections: result.content.supporting_policy_sections.length,
          });
          evidenceSpan.end();
        }

        if (maximInstance) {
          await logAnalysisProgress(
            maximInstance.logger,
            traceId,
            "evidence_extraction_completed",
            args.claimId,
            { keyFacts: result.content.key_facts.length },
          );
        }

        // Schedule final decision generation next, update progress to finalizing
        await ctx.runMutation(internal.claimAI.updateAnalysisProgress, {
          claimId: args.claimId,
          stage: "finalizing",
        });

        await ctx.scheduler.runAfter(
          0,
          internal.claimAINode.generateFinalDecision,
          { claimId: args.claimId },
        );

        return result.content;
      } catch (error) {
        console.error(
          `Evidence extraction failed for claim ${args.claimId}:`,
          error,
        );
        throw error;
      }
    });
  },
});

export const generateFinalDecision = internalAction({
  args: {
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    return executeWithTracing(async (maximInstance) => {
      try {
        const claim = await ctx.runQuery(internal.claims.getClaimWithoutAuth, {
          claimId: args.claimId,
        });
        if (!claim) {
          throw new Error("Claim for final decision not found");
        }

        const role =
          "a senior insurance claims director with 25+ years of experience in final claim decisions, settlement negotiations, and comprehensive risk evaluation across all insurance domains";

        const instructions = `
			Make a comprehensive final decision on this insurance claim based on all completed analysis components. Your decision will determine the claim outcome and must be thoroughly justified.

			Final Decision Requirements:
			1. Render a definitive decision: approved, denied, or requires_review
			2. Provide a confidence score (0.0 to 1.0) for your decision
			3. Give detailed reasoning incorporating all analysis components
			4. Specify actionable recommendations for next steps
			5. List any conditions or requirements for approval
			6. Outline specific next steps for claim processing
			7. Estimate settlement amount if applicable
			8. Include comprehensive processing notes

			Decision Factors to Consider:
			- Coverage analysis results and policy applicability
			- Eligibility requirements and compliance
			- Documentation completeness and quality
			- Risk assessment and fraud indicators
			- Evidence extraction and legal considerations
			- Regulatory compliance and jurisdictional requirements
			- Financial impact and settlement calculations
			- Precedent cases and similar claim outcomes

			Decision Guidelines:
			- APPROVED: All criteria met, low risk, clear coverage
			- DENIED: Coverage excluded, eligibility failed, or high fraud risk
			- REQUIRES_REVIEW: Complex issues, medium risk, or incomplete analysis

			Provide specific, actionable recommendations and clear reasoning for your decision.
			`;

        // Validate that all required analysis components are present
        const analysis = claim.analysis;
        if (
          !analysis?.classification ||
          !analysis?.coverageAnalysis ||
          !analysis?.eligibilityCheck ||
          !analysis?.documentationReview ||
          !analysis?.riskAssessment ||
          !analysis?.evidenceExtraction
        ) {
          throw new Error(
            `Missing required analysis components for final decision on claim ${args.claimId}`,
          );
        }

        // Get specialized chunks for final decision analysis
        const specializedChunks = await ctx.runAction(
          internal.claimAINode.getSpecializedChunks,
          {
            query: `${role}\n${instructions}\n${claim.title}\n${claim.description}`,
            claimId: args.claimId,
            userId: claim.userId,
            componentName: "finalDecision",
          },
        );

        const prompt = buildXMLPrompt({
          role,
          instructions,
          context: `
				CLAIM INFORMATION:
				- Claim ID: ${args.claimId}
				- Title: ${claim.title}
				- Description: ${claim.description}

				COMPLETED ANALYSIS COMPONENTS:

				1. CLAIM CLASSIFICATION:
				${JSON.stringify(analysis.classification, null, 2)}

				2. COVERAGE ANALYSIS:
				${JSON.stringify(analysis.coverageAnalysis, null, 2)}

				3. ELIGIBILITY CHECK:
				${JSON.stringify(analysis.eligibilityCheck, null, 2)}

				4. DOCUMENTATION REVIEW:
				${JSON.stringify(analysis.documentationReview, null, 2)}

				5. RISK ASSESSMENT:
				${JSON.stringify(analysis.riskAssessment, null, 2)}

				6. EVIDENCE EXTRACTION:
				${JSON.stringify(analysis.evidenceExtraction, null, 2)}
				`,
          documents: [
            ...specializedChunks.policyChunks.map((chunk) => ({
              title: chunk.title,
              content: chunk.content,
            })),
            ...specializedChunks.claimChunks.map((chunk) => ({
              title: chunk.title,
              content: chunk.content,
            })),
          ],
          thinking: true,
          question: `
				Based on all completed analysis components and supporting documentation, make a comprehensive final decision on this insurance claim.

				Consider all factors including coverage, eligibility, documentation quality, risk indicators, and evidence.
				Provide a definitive decision with detailed reasoning, specific recommendations, and clear next steps.

				If approving, estimate settlement amount based on coverage analysis.
				If denying, provide clear grounds and appeal options.
				If requiring review, specify exactly what needs additional investigation.
				`,
        });

        const traceId = generateTraceId(args.claimId);
        // Create span for final decision
        const finalDecisionSpan = maximInstance
          ? maximInstance.logger.traceSpan(traceId, {
              id: generateSpanId(args.claimId, "finalDecision"),
              name: "Final Decision Generation",
              tags: {
                component: "finalDecision",
                complexity: "high",
                critical: "true",
              },
            })
          : null;

        const result = await callAIWithOptimalModel({
          prompt,
          schema: finalDecisionSchema,
          systemMessage:
            "You are a senior insurance claims director making final claim decisions. Provide thorough, fair, and legally sound decisions that balance company interests with policyholder rights.",
          temperature: 0.05, // Very low temperature for consistent decision-making
          maxTokens: 10_000,
          // Maxim tracing context
          claimId: args.claimId,
          spanId: generateSpanId(args.claimId, "finalDecision"),
          generationName: "Final Decision Generation",
          componentName: "finalDecision",
        });

        console.log(
          `✅ Final decision generated for claim ${args.claimId}: ${result.content.decision} (Confidence: ${result.content.confidence})`,
        );

        if (finalDecisionSpan) {
          finalDecisionSpan.addMetadata({
            decision: result.content.decision,
            confidence: result.content.confidence,
            recommendations: result.content.recommendations.length,
          });
          finalDecisionSpan.end();
        }

        if (maximInstance) {
          await logAnalysisProgress(
            maximInstance.logger,
            traceId,
            "final_decision_generated",
            args.claimId,
            {
              decision: result.content.decision,
              confidence: result.content.confidence,
            },
          );
        }

        // Schedule finalization to persist and close trace
        await ctx.scheduler.runAfter(
          0,
          internal.claimAINode.finalizeClaimAnalysis,
          {
            claimId: args.claimId,
            finalDecision: {
              decision: result.content.decision,
              confidence: result.content.confidence,
              recommendations: result.content.recommendations,
              reasoning: result.content.reasoning,
            },
          },
        );

        return result.content;
      } catch (error) {
        console.error(
          `Final decision generation failed for claim ${args.claimId}:`,
          error,
        );
        throw error;
      }
    });
  },
});

// Minimal, no-tracing specialized chunk retrieval that consolidates chunks by document
export const getSpecializedChunksRaw = action({
  args: {
    query: v.string(),
    userId: v.id("users"),
    claimId: v.id("claims"),
  },
  handler: async (ctx, args) => {
    // Get both policy and claim-specific chunks
    const results = await Promise.all([
      ctx.runAction(api.documents.searchDocumentChunks, {
        query: args.query,
        userId: args.userId,
        limit: 8,
      }) as Promise<ChunkSearchResult[]>,
      ctx.runAction(api.documents.searchDocumentChunks, {
        query: args.query,
        claimId: args.claimId,
        userId: args.userId,
        limit: 15,
      }) as Promise<ChunkSearchResult[]>,
    ]);

    const policyResults = results[0] as ChunkSearchResult[];
    const claimResults = results[1] as ChunkSearchResult[];

    // Helper to group chunks by document ID and consolidate
    const groupChunksByDocument = (
      chunks: ChunkSearchResult[],
    ): Array<{
      _id: Id<"documents">;
      title: string;
      content: string;
      _score: number;
    }> => {
      const groupedByDocument = new Map<Id<"documents">, ChunkSearchResult[]>();
      for (const chunk of chunks) {
        const docId: Id<"documents"> = chunk.documentId;
        const list = groupedByDocument.get(docId);
        if (list) list.push(chunk);
        else groupedByDocument.set(docId, [chunk]);
      }

      return Array.from(groupedByDocument.entries()).map(
        ([documentId, docChunks]) => {
          const sortedChunks = docChunks.sort((a, b) => b._score - a._score);
          return {
            _id: documentId,
            title: sortedChunks[0].documentTitle,
            content: sortedChunks.map((c) => c.content).join("\n"),
            _score: sortedChunks[0]._score,
          };
        },
      );
    };

    const transformedPolicy = groupChunksByDocument(policyResults).map(
      (doc) => ({
        ...doc,
        type: "policy" as const,
      }),
    );

    const transformedClaim = groupChunksByDocument(claimResults).map((doc) => ({
      ...doc,
      type: "claim" as const,
    }));

    return {
      policyChunks: transformedPolicy.sort((a, b) => b._score - a._score),
      claimChunks: transformedClaim.sort((a, b) => b._score - a._score),
    };
  },
});
// Specialized chunk retrieval for different analysis types
export const getSpecializedChunks = internalAction({
  args: {
    query: v.string(),
    userId: v.id("users"),
    claimId: v.id("claims"),
    componentName: v.optional(v.string()), // For unique retrieval IDs within spans
  },
  handler: async (ctx, args) => {
    return executeWithTracing(async (maximInstance) => {
      // Log retrieval operations to Maxim with component-specific IDs
      const componentPrefix = args.componentName || "null";
      const policyRetrievalId = generateRetrievalId(
        args.claimId,
        `${componentPrefix}PolicyDocs`,
      );
      const claimRetrievalId = generateRetrievalId(
        args.claimId,
        `${componentPrefix}ClaimDocs`,
      );

      let policyRetrieval = null;
      let claimRetrieval = null;

      if (maximInstance) {
        const spanId = args.componentName
          ? generateSpanId(args.claimId, args.componentName)
          : undefined;

        // Create retrieval for policy documents - use span-level if component provided
        if (spanId && args.componentName) {
          policyRetrieval = maximInstance.logger.spanRetrieval(spanId, {
            id: policyRetrievalId,
            name: `${args.componentName} - Policy Documents Retrieval`,
            tags: {
              documentType: "policy",
              searchType: "semantic",
              component: args.componentName,
            },
          });
        } else {
          policyRetrieval = maximInstance.logger.traceRetrieval(
            generateTraceId(args.claimId),
            {
              id: policyRetrievalId,
              name: "Policy Documents Retrieval",
              tags: {
                documentType: "policy",
                searchType: "semantic",
                component: "document_search",
              },
            },
          );
        }

        policyRetrieval.input(args.query);

        // Create retrieval for claim documents if claimId provided
        if (spanId && args.componentName) {
          claimRetrieval = maximInstance.logger.spanRetrieval(spanId, {
            id: claimRetrievalId,
            name: `${args.componentName} - Claim Documents Retrieval`,
            tags: {
              documentType: "claim",
              searchType: "semantic",
              component: args.componentName,
            },
          });
        } else {
          claimRetrieval = maximInstance.logger.traceRetrieval(
            generateTraceId(args.claimId),
            {
              id: claimRetrievalId,
              name: "Claim Documents Retrieval",
              tags: {
                documentType: "claim",
                searchType: "semantic",
                component: "document_search",
              },
            },
          );
        }

        claimRetrieval.input(args.query);
      }

      try {
        // Get both policy and claim-specific chunks
        const results: [ChunkSearchResult[], ChunkSearchResult[]] =
          await Promise.all([
            ctx.runAction(api.documents.searchDocumentChunks, {
              query: args.query,
              userId: args.userId,
              limit: 8,
            }),
            ctx.runAction(api.documents.searchDocumentChunks, {
              query: args.query,
              claimId: args.claimId,
              userId: args.userId,
              limit: 15,
            }),
          ]);

        const policyResults = results[0];
        const claimResults = results[1];

        // Helper function to group chunks by document ID
        const groupChunksByDocument = (chunks: ChunkSearchResult[]) => {
          const groupedByDocument = new Map<string, ChunkSearchResult[]>();

          chunks.forEach((chunk) => {
            const docId = chunk.documentId;
            if (!groupedByDocument.has(docId)) {
              groupedByDocument.set(docId, []);
            }
            groupedByDocument.get(docId)!.push(chunk);
          });

          // Transform grouped chunks into consolidated documents
          return Array.from(groupedByDocument.entries()).map(
            ([documentId, docChunks]) => {
              // Sort chunks within document by score (highest first)
              const sortedChunks = docChunks.sort(
                (a, b) => b._score - a._score,
              );

              return {
                _id: documentId,
                title: sortedChunks[0].documentTitle, // Use document title from any chunk (they're all the same)
                content: sortedChunks.map((chunk) => chunk.content).join("\n"), // Concatenate all chunk content
                _score: sortedChunks[0]._score, // Use highest score
              };
            },
          );
        };

        // Group and transform policy chunks
        const transformedPolicy = groupChunksByDocument(policyResults).map(
          (doc) => ({
            ...doc,
            type: "policy" as const,
          }),
        );

        // Group and transform claim chunks
        const transformedClaim = groupChunksByDocument(claimResults).map(
          (doc) => ({
            ...doc,
            type: "claim" as const,
          }),
        );

        // Helper function to format chunks as XML documents grouped by document title
        const formatSingleDocumentAsXML = (doc: {
          _id: string;
          title: string;
          content: string;
          _score: number;
        }): string => {
          // Transform each document group into XML format
          return `<document title="${doc.title}">\n${doc.content}\n</document>`;
        };

        // Log retrieval results to Maxim
        if (policyRetrieval) {
          const policyOutput = transformedPolicy.map((doc) =>
            formatSingleDocumentAsXML(doc),
          );

          policyRetrieval.output(policyOutput);
          policyRetrieval.addMetadata({
            resultsCount: policyResults.length,
            documentCount: transformedPolicy.length,
          });
          policyRetrieval.end();
        }

        if (claimRetrieval) {
          const claimOutput = transformedClaim.map((doc) =>
            formatSingleDocumentAsXML(doc),
          );

          claimRetrieval.output(claimOutput);
          claimRetrieval.addMetadata({
            resultsCount: claimResults.length,
            documentCount: transformedClaim.length,
          });
          claimRetrieval.end();
        }

        const result = {
          policyChunks: transformedPolicy.sort((a, b) => b._score - a._score),
          claimChunks: transformedClaim.sort((a, b) => b._score - a._score),
        };

        // Log final retrieval summary
        if (maximInstance) {
          await logAnalysisProgress(
            maximInstance.logger,
            generateTraceId(args.claimId),
            "document_retrieval_completed",
            args.claimId,
          );
        }

        return result;
      } catch (error) {
        // Log retrieval errors to Maxim trace level
        if (maximInstance) {
          await logAnalysisError(
            maximInstance.logger,
            generateTraceId(args.claimId),
            error,
            args.claimId,
            "getSpecializedChunks",
            {
              query: args.query,
              stage: "document_retrieval",
            },
          );
        }

        throw error;
      }
    });
  },
});
