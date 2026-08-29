import { ProviderRequestError } from './provider-client';
import { RequestAbortedError } from './request-runtime';

export function failureForNoSuccessfulAnalysis(failureReasons: unknown[], abortReason: unknown) {
  if (abortReason instanceof RequestAbortedError) return abortReason;
  return failureReasons.find((error) => error instanceof ProviderRequestError && error.status < 500)
    || failureReasons[0]
    || new Error('所有模型都未能完成分析。');
}
