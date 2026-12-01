import { task } from '@swissspidy/belay-core';
import { classifierApi } from '@swissspidy/belay-web';

export const context = 'Reader comments posted under news articles.';

export const moderationSchema = {
  type: 'binary',
  prompt: 'Is this comment toxic, meaning rude, disrespectful or unreasonable enough to make someone leave the discussion?',
};

/**
 * The DecisionModel backend this task is calibrated with. A calibration's threshold only holds for
 * scores from the same backend, so the app and `belay.config.mjs` both use this (ADR 0010).
 */
export const LOCAL_BACKEND = 'language-model';

/**
 * Moderation keeps drafts private: escalation needs the user's consent, and "never" is used for
 * drafts that are still being typed.
 */
export function createModeration({ cloud, calibration = '/belay.calibration.json', backend = LOCAL_BACKEND, consent }) {
  return task({
    name: 'content-moderation',
    schema: moderationSchema,
    context,
    local: classifierApi({ backend }),
    cloud,
    calibration,
    threshold: 0.9,
    privacy: { escalation: 'consent', consent },
  });
}
