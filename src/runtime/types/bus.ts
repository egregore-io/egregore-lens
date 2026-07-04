export interface RuntimeBusFrame {
  kind: string;
  payload: unknown;
}

export interface RuntimeBusChannelSubscription {
  channelId: string;
  channelName: string;
  close(): void;
}

export interface RuntimeBusChannelOptions {
  signal?: AbortSignal;
  createChannelId?: () => string;
}
