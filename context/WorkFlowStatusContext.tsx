"use client";

import { OfferCreationStatus } from "@/types/offer";
import type { TenderExtractionWorkflowStreamEvent } from "@/lib/workflow/project";
import type { ExtractionActivity } from "@/lib/projects/extraction-progress";
import { followNdjsonStream } from "@/lib/http/follow-ndjson-stream";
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
    // Only a stream read from the start resets what it reports; a reconnect
    // picks up where the last one stopped and keeps the progress on screen.
    if (startIndexRef.current === 0) {
      setCreatingOffer(defaultCreatingOffer);
      setExtractingTender(defaultExtractingTender);
      setExtractingChecklist(null);
    }

    // A dropped connection is reopened from the last event received
    // (lib/http/follow-ndjson-stream.ts); only the run closing its stream, a
    // refusal, or repeated drops end this.
    const outcome = await followNdjsonStream({
      url: (startIndex) => `/api/resume-stream/${id}?startIndex=${startIndex}`,
      startIndex: startIndexRef.current,
      signal: controller.signal,
      onConnected: () => {
        setConnected(true);
        setLoading(false);
      },
      onDrop: ({ message, attempt, maxAttempts, startIndex }) => {
        console.warn(
          `Workflow stream dropped (${message}); reconnecting from event ${startIndex}, attempt ${attempt} of ${maxAttempts}.`,
        );
        setConnected(false);
        setLoading(true);
      },
      onLine: (line, nextIndex) => {
        startIndexRef.current = nextIndex;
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
      },
    });

    // An aborted follow was replaced or stopped; whoever did that owns state.
    if (outcome.kind === "aborted") return;
    setConnected(false);
    setLoading(false);
    if (outcome.kind === "refused") {
      setError("Unable to connect to workflow stream.");
    } else if (outcome.kind === "gave-up") {
      setError(
        `Lost the connection to the workflow and could not reconnect (${outcome.message}).`,
      );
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
