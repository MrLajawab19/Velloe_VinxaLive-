import crypto from "node:crypto";
import type { SpokenLanguage } from "@vinxa/shared";
import type { AuthoritativeBotSegment, UpsertParticipantInput } from "../db/repository.js";
import type {
  CreateRemoteBotInput,
  CreateRemoteBotOutput,
  MeetingBotProvider,
  RemoteBotSnapshot,
} from "./types.js";

export interface MockBotScriptItem {
  platformParticipantId: string;
  displayName: string | null;
  isHost: boolean;
  startMs: number;
  endMs: number;
  text: string;
}

const DEFAULT_EN_SCRIPT: readonly MockBotScriptItem[] = [
  {
    platformParticipantId: "mock-p-101",
    displayName: "Aarav Mehta",
    isHost: true,
    startMs: 500,
    endMs: 3200,
    text: "Welcome everyone. Today we are finalizing the Q3 onboarding release checklist.",
  },
  {
    platformParticipantId: "mock-p-102",
    displayName: "Priya Nair",
    isHost: false,
    startMs: 3600,
    endMs: 6500,
    text: "API load tests passed this morning, and we should freeze schema changes today.",
  },
  {
    // Intentional overlapping speech with Priya Nair to verify concurrent speaker preservation.
    platformParticipantId: "mock-p-103",
    displayName: "Vikram Rao",
    isHost: false,
    startMs: 5200,
    endMs: 8100,
    text: "Agreed, I will verify the staging deployment and share sign-off before 5 PM.",
  },
  {
    platformParticipantId: "mock-p-101",
    displayName: "Aarav Mehta",
    isHost: true,
    startMs: 8400,
    endMs: 11200,
    text: "Perfect. Priya, please publish the release notes once Vikram signs off.",
  },
];

const DEFAULT_HI_SCRIPT: readonly MockBotScriptItem[] = [
  {
    platformParticipantId: "mock-p-101",
    displayName: "Aarav Mehta",
    isHost: true,
    startMs: 500,
    endMs: 3400,
    text: "नमस्ते टीम, आज हम रिलीज़ चेकलिस्ट को फाइनल कर रहे हैं।",
  },
  {
    platformParticipantId: "mock-p-102",
    displayName: "Priya Nair",
    isHost: false,
    startMs: 3700,
    endMs: 6800,
    text: "टेस्टिंग पूरी हो गई है और डेटाबेस माइग्रेशन तैयार है।",
  },
  {
    platformParticipantId: "mock-p-103",
    displayName: "Vikram Rao",
    isHost: false,
    startMs: 5400,
    endMs: 8300,
    text: "मैं शाम पाँच बजे से पहले डिप्लॉयमेंट वेरिफाई कर दूँगा।",
  },
];

const DEFAULT_MULTI_SCRIPT: readonly MockBotScriptItem[] = [
  {
    platformParticipantId: "mock-p-101",
    displayName: "Aarav Mehta",
    isHost: true,
    startMs: 500,
    endMs: 3300,
    text: "हम today Q3 launch checklist को finalize कर रहे हैं।",
  },
  {
    platformParticipantId: "mock-p-102",
    displayName: "Priya Nair",
    isHost: false,
    startMs: 3600,
    endMs: 6500,
    text: "Staging checks सब green हैं, we can lock Friday deploy.",
  },
  {
    platformParticipantId: "mock-p-103",
    displayName: "Vikram Rao",
    isHost: false,
    startMs: 5100,
    endMs: 8000,
    text: "Bilkul, मैं release sign-off आज 5 PM तक भेज दूँगा।",
  },
];

export interface MockBotInstance {
  botId: string;
  language: SpokenLanguage;
  script: readonly MockBotScriptItem[];
  leftEarly: boolean;
  mediaDeleted: boolean;
}

/**
 * Offline MeetingBotProvider that simulates "Vinxa Bot" with 3 speakers and overlapping speech,
 * making zero external network requests.
 */
export class MockBotProvider implements MeetingBotProvider {
  readonly name = "mock" as const;
  private readonly bots = new Map<string, MockBotInstance>();

  constructor(private readonly customScript?: readonly MockBotScriptItem[]) {}

  async createBot(input: CreateRemoteBotInput): Promise<CreateRemoteBotOutput> {
    const botId = `mock-bot-${crypto.randomUUID()}`;
    const script =
      this.customScript ??
      (input.language === "hi"
        ? DEFAULT_HI_SCRIPT
        : input.language === "multi"
          ? DEFAULT_MULTI_SCRIPT
          : DEFAULT_EN_SCRIPT);

    this.bots.set(botId, {
      botId,
      language: input.language,
      script,
      leftEarly: false,
      mediaDeleted: false,
    });
    return { botId, status: "joining" };
  }

  getMockBotScript(botId: string): readonly MockBotScriptItem[] {
    return this.bots.get(botId)?.script ?? DEFAULT_EN_SCRIPT;
  }

  async getBot(botId: string): Promise<RemoteBotSnapshot> {
    const bot = this.bots.get(botId);
    if (!bot) {
      return {
        botId,
        status: "failed",
        subCode: "bot_not_found",
        transcriptStatus: "failed",
        transcriptDownloadUrl: null,
        startedAt: null,
        endedAt: null,
      };
    }
    return {
      botId,
      status: bot.leftEarly ? "done" : "recording",
      subCode: null,
      transcriptStatus: "done",
      transcriptDownloadUrl: `mock://transcript/${botId}`,
      startedAt: new Date().toISOString(),
      endedAt: bot.leftEarly ? new Date().toISOString() : null,
    };
  }

  async fetchFinalTranscript(downloadUrl: string): Promise<{
    participants: UpsertParticipantInput[];
    segments: AuthoritativeBotSegment[];
  }> {
    const botId = downloadUrl.replace(/^mock:\/\/transcript\//, "");
    const script = this.getMockBotScript(botId);
    const participantsMap = new Map<string, UpsertParticipantInput>();
    const segments: AuthoritativeBotSegment[] = [];

    for (const item of script) {
      if (!participantsMap.has(item.platformParticipantId)) {
        participantsMap.set(item.platformParticipantId, {
          platformParticipantId: item.platformParticipantId,
          displayName: item.displayName,
          isHost: item.isHost,
        });
      }
      segments.push({
        platformParticipantId: item.platformParticipantId,
        displayName: item.displayName,
        isHost: item.isHost,
        text: item.text,
        startMs: item.startMs,
        endMs: item.endMs,
        providerEventKey: `mock:${item.platformParticipantId}:${item.startMs}:${item.endMs}`,
      });
    }

    return {
      participants: Array.from(participantsMap.values()),
      segments,
    };
  }

  async leaveBot(botId: string): Promise<void> {
    const bot = this.bots.get(botId);
    if (bot) {
      bot.leftEarly = true;
    }
  }

  async deleteBotMedia(botId: string): Promise<void> {
    const bot = this.bots.get(botId);
    if (bot) {
      bot.mediaDeleted = true;
    }
  }
}
