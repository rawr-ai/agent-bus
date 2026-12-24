import { withRequestOrigin } from "../../../../../../../../src/fluree-request-summary.ts";
import type {
  BulletinUpdate,
  DirectoryUpdate,
  OrientRequest,
} from "../../../../../../../../src/orientation-model.ts";
import type { orientationReader } from "../../../../model/policy";
import type { makeDesignation } from "./designation";

export function orientationOperations(
  { updateDirectory, updateBulletin }: ReturnType<typeof makeDesignation>,
  timedOrient: ReturnType<typeof orientationReader>
) {
  return {
    directory: (params: DirectoryUpdate) =>
      updateDirectory(params).pipe(withRequestOrigin("bus_write")),
    bulletin: (params: BulletinUpdate) =>
      updateBulletin(params).pipe(withRequestOrigin("bus_write")),
    orient: (params: OrientRequest) =>
      timedOrient(params).pipe(withRequestOrigin("bus_orientation")),
  };
}
