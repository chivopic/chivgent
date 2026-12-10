import type { IpcResult, ListModelsRequest, ModelsListedMessage } from "../protocol/messages.js";

type ListingRequest = Pick<ListModelsRequest, "provider" | "requestId">;
type ModelListing = {
  readonly models?: readonly string[];
  readonly requestId?: string;
  readonly error?: string;
};

export interface SettingsModelState {
  readonly model: string;
  readonly lists: Readonly<Partial<Record<ListingRequest["provider"], ModelListing>>>;
}

export function beginModelList(state: SettingsModelState, { provider, requestId }: ListingRequest): SettingsModelState {
  return {
    ...state,
    lists: { ...state.lists, [provider]: { models: state.lists[provider]?.models, requestId } },
  };
}

export function finishModelList(
  state: SettingsModelState,
  { provider, requestId }: ListingRequest,
  result: IpcResult<ModelsListedMessage>,
): SettingsModelState {
  const current = state.lists[provider];
  if (current?.requestId !== requestId) return state;
  const listing = !result.ok ? { models: current.models, error: result.message }
    : result.value.provider === provider && result.value.requestId === requestId ? { models: result.value.models }
    : { models: current.models, error: "模型列表响应无效。" };
  return { ...state, lists: { ...state.lists, [provider]: listing } };
}
