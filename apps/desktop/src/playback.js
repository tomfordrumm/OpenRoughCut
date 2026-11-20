export function previewKeyframeOptions(frameRate) {
  const framesPerSecond = frameRate.numerator / frameRate.denominator;
  const maximumGopFrames = Math.max(1, Math.round(framesPerSecond));
  return [
    "-g", String(maximumGopFrames),
    "-force_key_frames", "expr:gte(t,n_forced*1)",
  ];
}
