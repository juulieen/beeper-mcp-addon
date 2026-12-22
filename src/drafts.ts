/** Drafts through the Beeper Client API: nothing is opened in Beeper's window, and nothing is sent. */
import { plainText } from "./messages.js";

export type DraftChat = {
  id: string;
  localChatID?: string;
  title?: string;
  network?: string;
  draft?: { text?: string; attachments?: Record<string, unknown> | unknown[] } | null;
};
type Api = <T>(path: string, init?: RequestInit) => Promise<T>;

/** Beeper applies a draft change about a second after answering: read it back until it shows, for this long. */
const APPLY_TIMEOUT_MS = 8000;
const POLL_MS = 250;

const chatPath = (chatID: string) => `/chats/${encodeURIComponent(chatID)}`;
const patchDraft = (api: Api, chatID: string, draft: { text: string } | null) =>
  api<unknown>(chatPath(chatID), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draft }) });

/** In drafts, mention links carry more attributes (id, class, onclick) before and after href: keep only href, as in messages. */
const simpleLinks = (html: string) =>
  html.replace(/<a\s([^<>]*)>/gi, (tag, attrs: string) => {
    const href = /(?:^|\s)href="([^"]*)"/i.exec(attrs)?.[1];
    return href === undefined ? tag : `<a href="${href}">`;
  });

/** The chat's draft as plain text (Beeper returns light HTML), or undefined when there is none or it is empty. */
export function draftOf(chat: DraftChat): { text: string; attachments: number } | undefined {
  const text = plainText(simpleLinks(chat.draft?.text ?? ""));
  const attachments = Object.keys(chat.draft?.attachments ?? {}).length;
  return text || attachments ? { text, attachments } : undefined;
}

export const readChat = (api: Api, chatID: string) => api<DraftChat>(`${chatPath(chatID)}?maxParticipantCount=0`);

/** Read the chat until its draft is there (or gone); undefined if that didn't happen in time. */
async function waitForDraft(api: Api, chatID: string, present: boolean, timeoutMs: number): Promise<DraftChat | undefined> {
  for (const deadline = Date.now() + timeoutMs; ; ) {
    const chat = await readChat(api, chatID);
    if (Boolean(draftOf(chat)) === present) return chat;
    if (Date.now() >= deadline) return undefined;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Remove the draft and check it is gone. Returns the draft that was there, if any. */
export async function clearDraft(api: Api, chatID: string, timeoutMs = APPLY_TIMEOUT_MS) {
  const chat = await readChat(api, chatID);
  const removed = draftOf(chat);
  if (removed) {
    await patchDraft(api, chat.id, null);
    if (!(await waitForDraft(api, chat.id, false, timeoutMs))) {
      throw new Error("Beeper accepted the request, but the chat still shows its draft. Nothing was sent.");
    }
  }
  return { chat, removed };
}

/** Write a draft and read it back. An existing draft is only replaced when asked. */
export async function setDraft(api: Api, chatID: string, text: string, replace = false, timeoutMs = APPLY_TIMEOUT_MS) {
  if (!text.trim()) throw new Error("The draft text is empty: use clear_draft to remove a draft.");
  const before = await readChat(api, chatID);
  const existing = draftOf(before);
  if (existing && !replace) {
    throw new Error(
      `This chat already has a draft, left unchanged${existing.attachments ? ` (${existing.attachments} attachment(s))` : ""}: ` +
        `${JSON.stringify(existing.text)}\nAsk the user, then pass replace: true to overwrite it.`,
    );
  }
  // Beeper only takes a new draft while the current one is empty.
  if (existing) await clearDraft(api, before.id, timeoutMs);
  // From here the old draft is gone: an error must give its text back.
  const lost = existing ? ` The previous draft was removed; its text was: ${JSON.stringify(existing.text)}` : "";
  let chat: DraftChat | undefined;
  try {
    await patchDraft(api, before.id, { text });
    chat = await waitForDraft(api, before.id, true, timeoutMs);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : err}${lost}`);
  }
  if (!chat) throw new Error(`Beeper accepted the request, but the chat shows no draft. Nothing was sent.${lost}`);
  return { chat, draft: draftOf(chat)!, replaced: existing };
}
