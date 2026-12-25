import { registerFeature } from "../../renderer/src/Shell";
import { subscribeToEvents } from "./installer.store";

registerFeature({
  name: "installer",
  subscribeToEvents,
});
