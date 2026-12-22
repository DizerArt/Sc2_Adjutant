import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";

export function errorMessage(code: string, locale: AppLanguage) {
  switch (code) {
    case "key_missing":
    case "key_locked": return uiText(locale, "saveAnAccessibleKeyInSettings");
    case "coach_auth": return uiText(locale, "serviceRejected");
    case "coach_probe": return uiText(locale, "coachProbe");
    case "coach_offline": return uiText(locale, "coachOffline");
    case "coach_funds": return uiText(locale, "coachFunds");
    case "coach_format": return uiText(locale, "coachFormat");
    case "key_invalid": return uiText(locale, "invalidCoachKey");
    case "key_store":
    case "key_unsupported": return uiText(locale, "windowsSecureStorageIsUnavailable");
    case "coach_access": return uiText(locale, "thisProjectCannotAccessTheModel");
    case "coach_limit": return uiText(locale, "apiRateLimitOrUsageQuotaReached");
    case "coach_storage": return uiText(locale, "reviewHistoryIsUnavailable");
    case "coach_model": return uiText(locale, "chooseAnAvailableModel");
    case "coach_busy": return uiText(locale, "anotherRequestIsStillInProgress");
    case "coach_network": return uiText(locale, "serviceUnreachable");
    case "coach_invalid": return uiText(locale, "theResponseIsIncompleteOrReferencesUnknownTimes");
    case "replay_changed": return uiText(locale, "theReplayChangedReopenItToContinue");
    default: return uiText(locale, "theReviewIsUnavailableTryAgainLater");
  }
}
