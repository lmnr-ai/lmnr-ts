import { BaseResource, type LaminarAuth } from "./index";

/** What became of one trace of an uploaded trajectory. */
export interface TrajectoryUploadResult {
  /** Position in the request of the trajectory this is about. */
  index: number;
  /** The trajectory's own `trajectory_id`. */
  trajectoryId?: string;
  /** Set when the trajectory marks its turns: each one is a trace. */
  turnId?: string;
  /**
   * `already_present`: an earlier upload stored it, nothing changed.
   * `in_progress`: another upload is storing it right now.
   * `invalid`: it can't be converted. `failed`: storing it failed, try again.
   */
  status: "imported" | "already_present" | "in_progress" | "invalid" | "failed";
  traceId?: string;
  spanCount?: number;
  error?: string;
}

/** Uploads ATIF trajectories. Needs user-token auth (`/v1/cli/trajectories`). */
export class TrajectoriesResource extends BaseResource {
  constructor(baseHttpUrl: string, auth: LaminarAuth) {
    super(baseHttpUrl, auth);
  }

  /**
   * Store trajectories as traces. Uploading one again is safe: traces that are
   * already stored are left alone.
   *
   * @param trajectories - ATIF files: a v1 document as an object, the records
   *   of a v2 file as an array, or the text of either.
   * @returns a result per trace, so several for a trajectory that marks its
   *   turns. Match them by `index`.
   */
  public async upload(
    trajectories: unknown[],
  ): Promise<TrajectoryUploadResult[]> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/trajectories`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ trajectories }),
      },
    );
    if (!response.ok) {
      throw await this.apiError(response);
    }
    const body = (await response.json()) as {
      trajectories: TrajectoryUploadResult[];
    };
    return body.trajectories;
  }
}
