import type { AgentTokenUsage } from "./agent-billing-port.js";
import type { AgentModelEndpoint } from "./agent-model-gateway.js";

export interface TranscribedAudioSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface SpeechTranscriptionResult {
  text: string;
  language?: string;
  durationSec?: number;
  segments?: TranscribedAudioSegment[];
  model: string;
}

export interface AudioUnderstandingResult {
  analysis: string;
  model: string;
  usage?: AgentTokenUsage;
}

export interface TranscribedMusicNote {
  startSec: number;
  endSec: number;
  durationSec: number;
  midi: number;
  pitch: string;
  confidence: number;
}

export interface MusicTranscriptionResult {
  instrument: string;
  analyzedStartSec: number;
  analyzedDurationSec: number;
  tempoBpm: number;
  timeSignature: string;
  estimatedKey: string;
  keyMode: string;
  keyConfidence: number;
  noteCount: number;
  measureCount: number;
  pitchRange: {
    lowestMidi: number;
    lowestPitch: string;
    highestMidi: number;
    highestPitch: string;
  };
  texture: "solo_or_clear_melody" | "accompanied_melody" | "dense_ensemble";
  averageNoteConfidence: number;
  percussiveRatio: number;
  chordsByBar: string[];
  notes: TranscribedMusicNote[];
  abcNotation: string;
  musicXml: string;
}

/** Private audio conversion and melody extraction boundary backed by document-converter. */
export interface AgentAudioProcessorPort {
  transcodeToMp3(
    bytes: Uint8Array,
    format: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; durationMs: number }>;

  transcribeMusic(
    bytes: Uint8Array,
    options: {
      format: string;
      instrument?: string;
      startSec?: number;
      maxDurationSec?: number;
      title?: string;
    },
    signal?: AbortSignal,
  ): Promise<MusicTranscriptionResult>;
}

/** Standalone speech-to-text provider boundary (for example Tencent Cloud SentenceRecognition). */
export interface AgentSpeechAsrPort {
  transcribe(
    input: {
      bytes: Uint8Array;
      format: string;
      language?: string;
    },
    signal?: AbortSignal,
  ): Promise<SpeechTranscriptionResult>;
}

/** OpenAI-compatible speech transcription and audio understanding adapter boundary. */
export interface AgentOpenAiAudioPort {
  transcribeSpeech(
    endpoint: AgentModelEndpoint,
    input: {
      bytes: Uint8Array;
      name: string;
      contentType: string;
      language?: string;
      prompt?: string;
      model?: string;
    },
    signal?: AbortSignal,
  ): Promise<SpeechTranscriptionResult>;

  understandAudio(
    endpoint: AgentModelEndpoint,
    input: {
      audioBytes: Uint8Array;
      format: "mp3" | "wav";
      prompt: string;
      model?: string;
    },
    signal?: AbortSignal,
  ): Promise<AudioUnderstandingResult>;
}
