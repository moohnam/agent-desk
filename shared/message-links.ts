export interface MessageTarget { sourceId: string; taskId: string; eventId: number }

export const isMessageEvent = (event: { kind: string }) => ['user', 'assistant', 'update'].includes(event.kind);
