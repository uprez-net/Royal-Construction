"use client";

import { OfferCreationStatus } from "@/types/offer";
import type { TenderExtractionWorkflowStreamEvent } from "@/lib/workflow/project";
import type { ExtractionActivity } from "@/lib/projects/extraction-progress";
import {
  COMPLIANCE_CHECKLIST_WORKFLOW,
  type ComplianceChecklistStreamEvent,
} from "@/types/compliance-workflow";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/**
 * ------------------------------------------------------------
 * TYPES
 * ------------------------------------------------------------
 */

type WorkflowStreamState = {
  runId: string | null;
  connected: boolean;
  loading: boolean;
  error: string | null;

  creatingOffer: OfferCreationStatus;
  extractingTender: TenderExtractionWorkflowStreamEvent;
  /** Every progress line the extraction run has reported, latest per id. */
  tenderActivity: ExtractionActivity[];
  extractingChecklist: ComplianceChecklistStreamEvent | null;

  startListening: (runId: string) => void;
  stopListening: () => void;
  reset: () => void;
};

const WorkflowStreamContext = createContext<WorkflowStreamState | null>(null);

/**
 * ------------------------------------------------------------
 * DEFAULTS
 * ------------------------------------------------------------
 */

const defaultCreatingOffer: OfferCreationStatus = {
  status: "FETCHING_DETAILS",
  progress: 0,
  message: [
    {
      step: "FETCHING_DETAILS",
      details: "Starting offer creation workflow",
    },
  ],
};

const defaultExtractingTender: TenderExtractionWorkflowStreamEvent = {
  type: "stage",
  stage: "Uploading documents",
  index: 0,
  total: 0,
};

/**
 * ------------------------------------------------------------
 * WORKFLOW STREAM PROVIDER
 * ------------------------------------------------------------
 *
 * Manages connection to a workflow stream, including file processing and report generation steps.
 * Provides real-time updates on processing status and handles automatic chaining between steps.
 * Designed to be used in the project details page to show live progress of report generation.
 * ------------------------------------------------------------
 */

export function WorkflowStreamProvider({
  initialRunId = null,
  children,
}: {
  initialRunId: string | null;
  children: React.ReactNode;
}) {
  const [runId, setRunId] = useState<string | null>(initialRunId);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [creatingOffer, setCreatingOffer] =
    useState<OfferCreationStatus | null>(null);
  const [extractingTender, setExtractingTender] =
    useState<TenderExtractionWorkflowStreamEvent | null>(null);
  const [extractingChecklist, setExtractingChecklist] =
    useState<ComplianceChecklistStreamEvent | null>(null);
  const [tenderActivity, setTenderActivity] = useState<ExtractionActivity[]>(
    [],
  );

  const abortRef = useRef<AbortController | null>(null);
  const startIndexRef = useRef(0);
  // The run the stream position belongs to. A retry starts a new run in the
  // same provider; reading it from the old run's position skipped its first
  // events, the result among them when the old run had written as many.
  const streamRunRef = useRef<string | null>(null);

  /**
   * ------------------------------------------------------------
   * RESET
   * ------------------------------------------------------------
   */

  const reset = useCallback(() => {
    setConnected(false);
    setLoading(false);
    setError(null);
    setRunId(null);
    setCreatingOffer(null);
    // Cleared alongside creatingOffer: a stale terminal event left here made a
    // second run in the same provider look finished before it started.
    setExtractingTender(null);
    setExtractingChecklist(null);
    setTenderActivity([]);
    startIndexRef.current = 0;
    streamRunRef.current = null;

    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  /**
   * ------------------------------------------------------------
   * STOP
   * ------------------------------------------------------------
   */

  const stopListening = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setConnected(false);
    setLoading(false);
  }, []);

  /**
   * ------------------------------------------------------------
   * STREAM READER
   * ------------------------------------------------------------
   */

  const connectToRun = useCallback(async (id: string) => {
    abortRef.current?.abort();

    const controller = new AbortController();
    abortRef.current = controller;

    if (streamRunRef.current !== id) {
      streamRunRef.current = id;
      startIndexRef.current = 0;
      setTenderActivity([]);
    }

    setRunId(id);
    setLoading(true);
    setError(null);
    setCreatingOffer(defaultCreatingOffer);
    setExtractingTender(defaultExtractingTender);
    setExtractingChecklist(null);
    try {
      const res = await fetch(
        `/api/resume-stream/${id}?startIndex=${startIndexRef.current}`,
        {
          method: "GET",
          signal: controller.signal,
        },
      );

      if (!res.ok || !res.body) {
        throw new Error("Unable to connect to workflow stream.");
      }

      setConnected(true);
      setLoading(false);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();

      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();

        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        /**
         * assumes each chunk is newline-delimited json
         */
        const parts = buffer.split("\n");
        buffer = parts.pop() || "";

        for (const line of parts) {
          if (!line.trim()) continue;

          startIndexRef.current += 1;

          try {
            const payload = JSON.parse(line);
            // The checklist workflow tags its events, because it shares the
            // "stage" / "result" / "error" shape with tender extraction and
            // one route carries both.
            if (payload.workflow === COMPLIANCE_CHECKLIST_WORKFLOW) {
              setExtractingChecklist(payload);
            } else if (payload.type === "activity" && payload.activity?.id) {
              // Kept apart from extractingTender: several lines can land in one
              // read, and a single "latest event" would drop all but the last.
              const activity = payload.activity as ExtractionActivity;
              setTenderActivity((current) => {
                const index = current.findIndex(
                  (entry) => entry.id === activity.id,
                );
                if (index === -1) return [...current, activity];
                const next = current.slice();
                next[index] = activity;
                return next;
              });
            } else if (
              payload.type === "stage"
              || payload.type === "result"
              || payload.type === "error"
            ) {
              setExtractingTender(payload);
            } else if (payload.status) {
              setCreatingOffer(payload);
            }
          } catch {
            console.error("Invalid stream payload:", line);
          }
        }
      }

      setConnected(false);
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Stream connection failed.";
      if (error instanceof DOMException && error.name === "AbortError") return;

      setError(message);
      setConnected(false);
      setLoading(false);
    }
  }, []);

  /**
   * ------------------------------------------------------------
   * PUBLIC START
   * ------------------------------------------------------------
   */

  const startListening = useCallback(
    (id: string) => {
      connectToRun(id);
    },
    [connectToRun],
  );

  /**
   * ------------------------------------------------------------
   * CLEANUP & INITIALIZATION
   * ------------------------------------------------------------
   * If initialRunId is provided, connect on mount. Clean up on unmount.
   * ------------------------------------------------------------
   */

  useEffect(() => {
    if (initialRunId) {
      queueMicrotask(() => {
        connectToRun(initialRunId);
      });
    }

    return () => {
      abortRef.current?.abort();
    };
  }, [initialRunId, connectToRun]);

  useEffect(() => {
    if (!runId || !connected) return;

    const interval = setInterval(
      () => {
        console.log("Refreshing SSE connection...");
        void connectToRun(runId);
      },
      15 * 60 * 1000,
    ); // 15 minutes

    return () => clearInterval(interval);
  }, [runId, connected, connectToRun]);

  const value = useMemo(
    () => ({
      runId,
      connected,
      loading,
      error,
      creatingOffer: creatingOffer ?? defaultCreatingOffer,
      extractingTender: extractingTender ?? defaultExtractingTender,
      tenderActivity,
      // Null rather than a default event: the checklist modal renders nothing
      // until the run actually reports, and a synthetic "stage 0" would show a
      // progress bar for work that has not started.
      extractingChecklist,
      startListening,
      stopListening,
      reset,
    }),
    [
      runId,
      connected,
      loading,
      error,
      creatingOffer,
      extractingTender,
      tenderActivity,
      extractingChecklist,
      startListening,
      stopListening,
      reset,
    ],
  );

  return (
    <WorkflowStreamContext.Provider value={value}>
      {children}
    </WorkflowStreamContext.Provider>
  );
}

/**
 * ------------------------------------------------------------
 * HOOK
 * ------------------------------------------------------------
 */

export function useWorkflowStream() {
  const context = useContext(WorkflowStreamContext);

  if (!context) {
    throw new Error(
      "useWorkflowStream must be used inside WorkflowStreamProvider",
    );
  }

  return context;
}
