// What the player says when a song fails, by mpv's error code (mpv/client.h). mpv has usually
// moved on by the time it shows, so it says "a song", not "this song". Each code keeps words of
// its own: diagnostics record the message, and an unknown code is named in it.
export const OUTPUT_FAILED = 'No sound output. Check your speakers or headphones, or choose another output.';
const MESSAGES: Record<number, string> = {
  [-13]: 'A song couldn\'t be opened. Check that the file is still there and the server is online.',
  [-14]: OUTPUT_FAILED,
  [-16]: 'A song couldn\'t be played. Its file has no sound in it.',
  [-17]: 'A song couldn\'t be played. Its file is damaged or in a format Squiggly can\'t read.',
};
export const playbackError = (code: number) => MESSAGES[code] ?? `A song couldn't be played (code ${code}).`;
