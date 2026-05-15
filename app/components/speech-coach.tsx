"use client";

import {
  ELEVENLABS_CONNECTION_TYPE,
  ELEVENLABS_SERVER_LOCATION,
} from "@/app/lib/elevenlabs-conversation-options";
import {
  VoiceConversation,
  type DisconnectionDetails,
} from "@elevenlabs/client";
import { ConversationProvider, useConversation } from "@elevenlabs/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";

/** Strengths / “what went well” coach — audible first */
export const POSITIVE_AGENT_ID: string =
  process.env.NEXT_PUBLIC_ELEVENLABS_POSITIVE_AGENT_ID ?? "agent_9601krp2m917fzhrctssdp7691a8";

/** Constructive improvements coach — muted until positives finish speaking */
export const IMPROVEMENT_AGENT_ID: string =
  process.env.NEXT_PUBLIC_ELEVENLABS_IMPROVEMENT_AGENT_ID ?? "agent_7201krp2we6hetm81dpszxz3yp6e";

const POSITIVE_FEEDBACK_CONTEXT =
  "The user has finished their rehearsal turn. Respond once with concise, genuine positives only (delivery, clarity, pacing, emotion). When you finish that single response, stop — do not speak again until the user starts a new session.";

/** Silence after the last user transcript before we ask the strengths coach for feedback */
const REHEARSAL_SILENCE_MS = 1_600;
/** Require this long in listening + not speaking after strengths audio before handoff (avoids mid‑pause glitches) */
const POSITIVE_TTS_END_SETTLE_MS = 550;

const IMPROVEMENT_FEEDBACK_CONTEXT =
  "The positives coach has fully finished its turn and gone silent. Your turn only now: give clear, concise improvement points — what to tighten, reorder, emphasize, or practice. Do not repeat praise. Respond once, then stop.";

function formatLaneDisconnect(label: string, details: DisconnectionDetails): string {
  if (details.reason === "error") {
    return `${label}: ${details.message}`;
  }
  if (details.reason === "agent") {
    const code = details.closeCode ?? "?";
    const reason =
      details.closeReason ||
      (details.context && "reason" in details.context
        ? String((details.context as CloseEvent).reason || "")
        : "");
    return reason
      ? `${label}: connection closed (${code}: ${reason})`
      : `${label}: connection closed (${code})`;
  }
  return `${label}: disconnected`;
}

/**
 * `useConversation().setVolume` throws if `conversationRef` is null. Status can
 * still be `"connected"` for a tick during connect/disconnect, so layout effects
 * must not assume a live session.
 */
function trySetConversationVolume(
  setVolume: (options: { volume: number }) => void,
  volume: number
): void {
  try {
    setVolume({ volume });
  } catch {
    /* no-op */
  }
}

type Phase =
  | "idle"
  | "connecting"
  | "dual_listening"
  | "waiting_positive_finish"
  | "playing_improvement";

type ConvStatus = "disconnected" | "connecting" | "connected" | "error";

type VoiceLaneControls = {
  start: () => void;
  end: () => void;
  muteMic: (muted: boolean) => void;
  setSpeakerVolume: (volume: number) => void;
  sendContext: (text: string) => void;
};

type CoachCtx = {
  phase: Phase;
  setPhase: Dispatch<SetStateAction<Phase>>;
  micError: string | null;
  setMicError: Dispatch<SetStateAction<string | null>>;
  positiveControls: React.MutableRefObject<VoiceLaneControls | null>;
  improvementControls: React.MutableRefObject<VoiceLaneControls | null>;
  positiveVoice: { isSpeaking: boolean; mode: "speaking" | "listening" };
  setPositiveVoice: Dispatch<
    SetStateAction<{ isSpeaking: boolean; mode: "speaking" | "listening" }>
  >;
  improvementVoice: { isSpeaking: boolean; mode: "speaking" | "listening" };
  setImprovementVoice: Dispatch<
    SetStateAction<{ isSpeaking: boolean; mode: "speaking" | "listening" }>
  >;
  positiveStatus: ConvStatus;
  setPositiveStatus: Dispatch<SetStateAction<ConvStatus>>;
  improvementStatus: ConvStatus;
  setImprovementStatus: Dispatch<SetStateAction<ConvStatus>>;
  /** After strengths feedback ends, keep its speaker at zero so only improvements are heard. */
  positiveOutputSuppressed: boolean;
  setPositiveOutputSuppressed: Dispatch<SetStateAction<boolean>>;
  /** Each user transcript on the strengths lane extends this; debounce → request strengths feedback. */
  onPositiveLaneUserUtterance: () => void;
  /** Clears rehearsal debounce + flags (new session / reset). */
  clearRehearsalOrchestration: () => void;
};

const CoachContext = createContext<CoachCtx | null>(null);

function useCoach() {
  const ctx = useContext(CoachContext);
  if (!ctx) throw new Error("useCoach must be used within SpeechCoachExperience.");
  return ctx;
}

export function SpeechCoachExperience({ children }: { children?: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const phaseRef = useRef<Phase>(phase);

  useLayoutEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const [micError, setMicError] = useState<string | null>(null);
  const positiveControls = useRef<VoiceLaneControls | null>(null);
  const improvementControls = useRef<VoiceLaneControls | null>(null);
  const [positiveVoice, setPositiveVoice] = useState<{
    isSpeaking: boolean;
    mode: "speaking" | "listening";
  }>({ isSpeaking: false, mode: "listening" });

  const [improvementVoice, setImprovementVoice] = useState<{
    isSpeaking: boolean;
    mode: "speaking" | "listening";
  }>({ isSpeaking: false, mode: "listening" });
  const [positiveStatus, setPositiveStatus] = useState<ConvStatus>("disconnected");
  const [improvementStatus, setImprovementStatus] =
    useState<ConvStatus>("disconnected");
  const [positiveOutputSuppressed, setPositiveOutputSuppressed] = useState(false);

  const rehearsalSilenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const positiveFeedbackSentRef = useRef(false);

  const clearRehearsalOrchestration = useCallback(() => {
    if (rehearsalSilenceTimerRef.current !== null) {
      clearTimeout(rehearsalSilenceTimerRef.current);
      rehearsalSilenceTimerRef.current = null;
    }
    positiveFeedbackSentRef.current = false;
  }, []);

  const schedulePositiveFeedbackAfterRehearsalSilence = useCallback(() => {
    if (phaseRef.current !== "dual_listening") return;
    if (rehearsalSilenceTimerRef.current !== null) {
      clearTimeout(rehearsalSilenceTimerRef.current);
      rehearsalSilenceTimerRef.current = null;
    }
    rehearsalSilenceTimerRef.current = setTimeout(() => {
      rehearsalSilenceTimerRef.current = null;
      if (phaseRef.current !== "dual_listening" || positiveFeedbackSentRef.current) return;
      positiveFeedbackSentRef.current = true;
      positiveControls.current?.sendContext(POSITIVE_FEEDBACK_CONTEXT);
      setPhase("waiting_positive_finish");
    }, REHEARSAL_SILENCE_MS);
  }, [setPhase]);

  const onPositiveLaneUserUtterance = useCallback(() => {
    schedulePositiveFeedbackAfterRehearsalSilence();
  }, [schedulePositiveFeedbackAfterRehearsalSilence]);

  const value = useMemo<CoachCtx>(
    () => ({
      phase,
      setPhase,
      micError,
      setMicError,
      positiveControls,
      improvementControls,
      positiveVoice,
      setPositiveVoice,
      improvementVoice,
      setImprovementVoice,
      positiveStatus,
      setPositiveStatus,
      improvementStatus,
      setImprovementStatus,
      positiveOutputSuppressed,
      setPositiveOutputSuppressed,
      onPositiveLaneUserUtterance,
      clearRehearsalOrchestration,
    }),
    [
      phase,
      micError,
      positiveVoice,
      improvementVoice,
      positiveStatus,
      improvementStatus,
      positiveOutputSuppressed,
      onPositiveLaneUserUtterance,
      clearRehearsalOrchestration,
    ]
  );

  return (
    <CoachContext.Provider value={value}>
      {children ?? (
        <div className="flex flex-col gap-10">
          <header className="max-w-xl space-y-3">
            <h2 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Dual-agent speech rehearsal
            </h2>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Both agents listen in parallel. When you pause after rehearsing, the strengths coach gives feedback,
              then improvements start automatically once strengths has finished speaking — strengths are ducked first
              so the two voices do not overlap.
            </p>
            <Hint />
          </header>

          <div className="grid gap-4 md:grid-cols-2">
            <ConversationProvider
              agentId={POSITIVE_AGENT_ID}
              connectionType={ELEVENLABS_CONNECTION_TYPE}
              serverLocation={ELEVENLABS_SERVER_LOCATION}
            >
              <LaneCard title="Strengths coach" subtitle="Positive feedback agent">
                <PositiveLane />
              </LaneCard>
            </ConversationProvider>
            <ConversationProvider
              agentId={IMPROVEMENT_AGENT_ID}
              connectionType={ELEVENLABS_CONNECTION_TYPE}
              serverLocation={ELEVENLABS_SERVER_LOCATION}
            >
              <LaneCard title="Improvements coach" subtitle="Next: improvements">
                <ImprovementLane />
              </LaneCard>
            </ConversationProvider>
          </div>

          <CoachHud />
        </div>
      )}
    </CoachContext.Provider>
  );
}

function Hint() {
  const badIds =
    POSITIVE_AGENT_ID.includes("YOUR_") ||
    IMPROVEMENT_AGENT_ID.includes("YOUR_");
  return badIds ? (
    <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
      Set{" "}
      <code className="font-mono">
        NEXT_PUBLIC_ELEVENLABS_POSITIVE_AGENT_ID
      </code>{" "}
      &{" "}
      <code className="font-mono">
        NEXT_PUBLIC_ELEVENLABS_IMPROVEMENT_AGENT_ID
      </code>{" "}
      in{" "}
      <code className="font-mono">
        .env.local
      </code>
      .
    </p>
  ) : null;
}

function LaneCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
      <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
        {title}
      </h3>
      <p className="mb-4 text-xs text-zinc-500 dark:text-zinc-400">{subtitle}</p>
      {children}
    </div>
  );
}

/** Positive-feedback lane exposes controls shared with HUD */
function PositiveLane() {
  const {
    setPositiveStatus,
    setPositiveVoice,
    setMicError,
    positiveControls: positiveControlsRef,
    positiveOutputSuppressed,
    onPositiveLaneUserUtterance,
  } = useCoach();
  const {
    status,
    message,
    startSession,
    endSession,
    setMuted,
    setVolume,
    sendContextualUpdate,
    mode,
    isSpeaking,
    isMuted,
    isListening,
  } = useConversation();

  // Depend on stable setters only — the full context value object changes when these
  // setters update state; listing `coach` here caused an infinite effect loop.
  useEffect(() => {
    setPositiveStatus(status as ConvStatus);
  }, [setPositiveStatus, status]);

  useEffect(() => {
    setPositiveVoice({ mode, isSpeaking });
  }, [setPositiveVoice, mode, isSpeaking]);

  // After strengths finishes its feedback turn, keep its speaker off so only improvements are audible.
  useLayoutEffect(() => {
    if (status !== "connected") return;
    const vol = positiveOutputSuppressed ? 0 : 1;
    trySetConversationVolume(setVolume, vol);
  }, [positiveOutputSuppressed, setVolume, status]);

  useLayoutEffect(() => {
    positiveControlsRef.current = {
      start() {
        startSession({
          onMessage(payload) {
            if (payload.role === "user") {
              onPositiveLaneUserUtterance();
            }
          },
          onConversationCreated(conv) {
            if (conv instanceof VoiceConversation) {
              conv.setVolume({ volume: 1 });
            }
          },
          onDisconnect(details) {
            setMicError(formatLaneDisconnect("Strengths coach", details));
          },
          onError(message) {
            setMicError(message || "Strengths lane error.");
          },
        });
      },
      end() {
        try {
          endSession();
        } catch {
          /* already closed */
        }
      },
      muteMic(muted) {
        setMuted(muted);
      },
      setSpeakerVolume(vol) {
        trySetConversationVolume(setVolume, vol);
      },
      sendContext(text) {
        sendContextualUpdate(text);
      },
    };
  }, [
    endSession,
    onPositiveLaneUserUtterance,
    positiveControlsRef,
    sendContextualUpdate,
    setMicError,
    setMuted,
    setVolume,
    startSession,
  ]);

  return (
    <dl className="grid gap-1 text-xs">
      <StatusRow label="Connection" value={status} />
      <StatusRow label="Mode" value={isSpeaking ? `speaking / ${mode}` : mode} />
      <StatusRow label="Listening" value={isListening ? "yes" : "no"} />
      <StatusRow label="Mic muted" value={isMuted ? "yes" : "no"} />
      {(status === "error" || message) && (
        <p className="text-red-700 dark:text-red-300">{message ?? "Error"}</p>
      )}
    </dl>
  );
}

/** Improvement lane: zero output volume until sequencer unmutes after positives finish */
function ImprovementLane() {
  const {
    setImprovementStatus,
    setImprovementVoice,
    setMicError,
    improvementControls: improvementControlsRef,
    phase,
  } = useCoach();
  const {
    status,
    message,
    startSession,
    endSession,
    setMuted,
    setVolume,
    sendContextualUpdate,
    mode,
    isSpeaking,
    isMuted,
    isListening,
  } = useConversation();

  useEffect(() => {
    setImprovementStatus(status as ConvStatus);
  }, [setImprovementStatus, status]);

  useEffect(() => {
    setImprovementVoice({ mode, isSpeaking });
  }, [setImprovementVoice, mode, isSpeaking]);

  // Mute improvements output unless we're in the dedicated phase; initial onConversationCreated
  // is not enough (WebSocket / reconnects / timing). Prevents both agents talking over each other.
  useLayoutEffect(() => {
    if (status !== "connected") return;
    const vol = phase === "playing_improvement" ? 1 : 0;
    trySetConversationVolume(setVolume, vol);
  }, [phase, setVolume, status]);

  useLayoutEffect(() => {
    improvementControlsRef.current = {
      start() {
        startSession({
          onConversationCreated(conv) {
            if (conv instanceof VoiceConversation) {
              conv.setVolume({ volume: 0 });
            }
          },
          onDisconnect(details) {
            setMicError(formatLaneDisconnect("Improvements coach", details));
          },
          onError(message) {
            setMicError(message || "Improvements lane error.");
          },
        });
      },
      end() {
        try {
          endSession();
        } catch {
          /* noop */
        }
      },
      muteMic(muted) {
        setMuted(muted);
      },
      setSpeakerVolume(vol) {
        trySetConversationVolume(setVolume, vol);
      },
      sendContext(text) {
        sendContextualUpdate(text);
      },
    };
  }, [
    endSession,
    improvementControlsRef,
    sendContextualUpdate,
    setMicError,
    setMuted,
    setVolume,
    startSession,
  ]);

  const volLabel =
    status === "connected" &&
    phase !== "waiting_positive_finish" &&
    phase !== "idle" &&
    phase !== "connecting"
      ? phase === "playing_improvement"
        ? "audible now"
        : "muted until positives finish"
      : "—";

  return (
    <dl className="grid gap-1 text-xs">
      <StatusRow label="Connection" value={status} />
      <StatusRow label="Mode" value={isSpeaking ? `speaking / ${mode}` : mode} />
      <StatusRow label="Listening" value={isListening ? "yes" : "no"} />
      <StatusRow label="Mic muted" value={isMuted ? "yes" : "no"} />
      <StatusRow label="Speaker" value={volLabel} />
      {(status === "error" || message) && (
        <p className="text-red-700 dark:text-red-300">{message ?? "Error"}</p>
      )}
    </dl>
  );
}

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt className="text-zinc-500 dark:text-zinc-400">{label}</dt>
      <dd className="font-medium capitalize text-zinc-900 dark:text-zinc-100">
        {value}
      </dd>
    </div>
  );
}

function CoachHud() {
  const coach = useCoach();
  const {
    phase,
    setPhase,
    micError,
    setMicError,
    positiveControls,
    improvementControls,
    positiveVoice,
    positiveStatus,
    improvementStatus,
    setPositiveOutputSuppressed,
    clearRehearsalOrchestration,
  } = coach;

  const phaseSyncRef = useRef(phase);

  useLayoutEffect(() => {
    phaseSyncRef.current = phase;
  }, [phase]);

  /**
   * Start improvements only after strengths is fully connected — two parallel
   * ConvAI handshakes can race and the server may drop one session (~seconds later).
   */
  const startImprovementAfterPositiveRef = useRef(false);

  const positiveTtsEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heardPositiveSpeakingRef = useRef(false);
  const improvementsHandoffSentRef = useRef(false);

  const clearImprovementAutoHandoff = () => {
    if (positiveTtsEndTimerRef.current !== null) {
      clearTimeout(positiveTtsEndTimerRef.current);
      positiveTtsEndTimerRef.current = null;
    }
    heardPositiveSpeakingRef.current = false;
    improvementsHandoffSentRef.current = false;
  };

  useEffect(() => {
    const clearSettleTimer = () => {
      if (positiveTtsEndTimerRef.current !== null) {
        clearTimeout(positiveTtsEndTimerRef.current);
        positiveTtsEndTimerRef.current = null;
      }
    };

    if (phase !== "waiting_positive_finish") {
      clearSettleTimer();
      heardPositiveSpeakingRef.current = false;
      return;
    }

    const { isSpeaking, mode } = positiveVoice;
    if (isSpeaking) {
      heardPositiveSpeakingRef.current = true;
    }

    if (!heardPositiveSpeakingRef.current) {
      clearSettleTimer();
      return;
    }

    if (isSpeaking || mode !== "listening") {
      clearSettleTimer();
      return;
    }

    if (positiveTtsEndTimerRef.current !== null) {
      return;
    }

    positiveTtsEndTimerRef.current = setTimeout(() => {
      positiveTtsEndTimerRef.current = null;
      if (improvementsHandoffSentRef.current) return;
      if (positiveStatus !== "connected" || improvementStatus !== "connected") return;
      if (phaseSyncRef.current !== "waiting_positive_finish") return;

      improvementsHandoffSentRef.current = true;
      flushSync(() => {
        setPositiveOutputSuppressed(true);
        setPhase("playing_improvement");
      });
      improvementControls.current?.sendContext(IMPROVEMENT_FEEDBACK_CONTEXT);
    }, POSITIVE_TTS_END_SETTLE_MS);
  }, [
    improvementControls,
    improvementStatus,
    phase,
    positiveStatus,
    positiveVoice,
    setPhase,
    setPositiveOutputSuppressed,
  ]);

  useEffect(() => {
    if (phase === "connecting" && positiveStatus === "connected" && improvementStatus === "connected") {
      setPhase("dual_listening");
    }
  }, [improvementStatus, phase, positiveStatus, setPhase]);

  /** When strengths is up, connect improvements (once per “Start parallel session”). */
  useEffect(() => {
    if (phase !== "connecting" || positiveStatus !== "connected") return;
    if (!startImprovementAfterPositiveRef.current) return;
    startImprovementAfterPositiveRef.current = false;
    improvementControls.current?.start();
  }, [improvementControls, phase, positiveStatus]);

  const resetRun = () => {
    clearRehearsalOrchestration();
    clearImprovementAutoHandoff();
    startImprovementAfterPositiveRef.current = false;
    setPositiveOutputSuppressed(false);
    positiveControls.current?.end();
    improvementControls.current?.end();
    setPhase("idle");
    setMicError(null);
  };

  const assertEnv = () => {
    if (
      POSITIVE_AGENT_ID.includes("YOUR_") ||
      IMPROVEMENT_AGENT_ID.includes("YOUR_")
    ) {
      setMicError("Set both agent IDs (env or constants) before starting.");
      return false;
    }
    return true;
  };

  const beginParallel = async () => {
    if (!assertEnv()) return;
    clearRehearsalOrchestration();
    clearImprovementAutoHandoff();
    setMicError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicError("Microphone is not available in this browser.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
    } catch (e) {
      if (e instanceof DOMException && e.name === "NotAllowedError") {
        setMicError("Microphone permission denied.");
      } else {
        setMicError("Could not access the microphone.");
      }
      return;
    }

    const p = positiveControls.current;
    const i = improvementControls.current;
    if (!p?.start || !i?.start) {
      setMicError("Voice lanes are not ready yet — try again in a moment.");
      return;
    }

    startImprovementAfterPositiveRef.current = true;
    setPositiveOutputSuppressed(false);
    setPhase("connecting");
    p.start();
  };

  const busyStarting = phase === "connecting";

  return (
    <section className="max-w-xl space-y-4 rounded-xl border border-zinc-200 bg-zinc-50 p-5 dark:border-zinc-800 dark:bg-zinc-900/40">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium text-zinc-700 dark:text-zinc-200">Flow:</span>
        <span className="rounded-full bg-white px-2 py-0.5 text-xs font-medium text-zinc-800 ring-1 ring-zinc-200 dark:bg-zinc-950 dark:text-zinc-200 dark:ring-zinc-700">
          {phase.replaceAll("_", " ")}
        </span>
      </div>

      {micError && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-200" role="alert">
          {micError}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={phase !== "idle" || busyStarting}
          onClick={beginParallel}
          className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white enabled:hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:enabled:hover:bg-zinc-200"
        >
          {busyStarting ? "Connecting…" : "Start parallel session"}
        </button>
        <button
          type="button"
          onClick={resetRun}
          className="rounded-lg px-3 py-2 text-sm text-zinc-600 underline-offset-2 hover:underline dark:text-zinc-400"
        >
          Reset
        </button>
      </div>

      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Strengths feedback is requested after about {REHEARSAL_SILENCE_MS / 1000}s of silence following your speech;
        improvements start only after strengths has finished (“listening” settles). Tune{" "}
        <code className="text-[0.65rem]">REHEARSAL_SILENCE_MS</code> /{" "}
        <code className="text-[0.65rem]">POSITIVE_TTS_END_SETTLE_MS</code> in code if needed. If playback still cuts off,
        check agent prompts on the ElevenLabs dashboard.
      </p>
    </section>
  );
}
