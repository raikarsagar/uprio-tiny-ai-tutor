// The lesson script lives in lesson.json so the browser and the Python agent read the same file.
export const LESSON = await (await fetch(new URL("./lesson.json", import.meta.url))).json();
