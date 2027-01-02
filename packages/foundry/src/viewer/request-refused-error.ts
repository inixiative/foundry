/**
 * @atlas
 * @kind helper
 * @partOf feature:viewer
 */

/** A request Foundry refuses, with the status its route answers; the viewer's error handler turns it into `{ error }`. */
export class RequestRefusedError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503 | 504,
    message: string,
  ) {
    super(message);
  }
}
