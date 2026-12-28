/** @remotion/media accepts the last frame whose PTS is at most 1 ms ahead.
 * Use the same tolerance for the cold still and Windows off-thread render. */
export const WEBCODECS_FRAME_TOLERANCE_SECONDS = 0.001;
