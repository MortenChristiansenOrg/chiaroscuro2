import { z } from "zod";
import { defineCommand } from "../../bus/contract";
import {
  INSTALLER_APPLY_UPDATE,
  INSTALLER_CHECK_FOR_UPDATES,
  INSTALLER_DISMISS_UPDATE,
} from "./installer.shared";

export const commandContracts = {
  [INSTALLER_CHECK_FOR_UPDATES]: defineCommand(z.undefined(), z.undefined(), {
    description: "Check the release server for an application update.",
    examples: [undefined],
    sideEffects: ["Contacts the release server"],
  }),
  [INSTALLER_APPLY_UPDATE]: defineCommand(z.undefined(), z.undefined(), {
    description: "Install a downloaded update and restart.",
    examples: [undefined],
    sideEffects: ["Quits the application and runs the installer"],
  }),
  [INSTALLER_DISMISS_UPDATE]: defineCommand(z.undefined(), z.undefined(), {
    description: "Dismiss the update notification.",
    examples: [undefined],
    sideEffects: ["Changes notification visibility"],
  }),
};
