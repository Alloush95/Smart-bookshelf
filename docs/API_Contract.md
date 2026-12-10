# Smart Bookshelf frontend API draft

The frontend uses the endpoint paths from the Parallel Development Plan. The payloads below fill in the parts of the plan that have no example yet. Agree on these shapes with the backend team before connecting a deployed service.

## Frontend modes

From `software/frontend`, run `npm ci` once and use one of these commands:

| Command | Data source |
| --- | --- |
| `npm run dev` | Local demo by default, including simulated hardware |
| `VITE_API_MODE=demo npm run dev` | Force the demo, including when a local environment file selects the API |
| `VITE_API_MODE=backend npm run dev` | Send requests to `/api` on the frontend origin |

Vite proxies `/api` to `http://127.0.0.1:3000` in development. Set `API_PROXY_TARGET` in `software/frontend/.env.local` to override the target. For a production build, set `VITE_API_MODE=backend` at build time and route `/api` to the backend on the same origin. The demo's browser storage and simulator are independent of API mode.

API mode fetches inventory and borrowing data on load, after writes, on network reconnect and every four seconds. Polling provides live updates until the team agrees on the proposed Socket.IO contract. On a read error, the page keeps the last successful data and offers a retry.

## Conventions

Application IDs are positive integers. Device IDs are strings. Weights are integer grams and timestamps are ISO 8601 strings. Use `Content-Type: application/json` for JSON responses. Successful writes may return HTTP 204 unless a response body is specified. Return an appropriate HTTP status and `{"message":"Human-readable error"}` for errors.

### Public endpoints

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/books` | None | `{"books":[BookCopy]}` |
| `GET /api/bookcases` | None | `{"bookcases":[Bookcase]}` |
| `POST /api/sections/:id/locate` | None | Acknowledge the queued LED command |
| `GET /api/borrowings/pending` | None | `{"borrowings":[Borrowing]}` awaiting a name |
| `POST /api/borrowings/:id/confirm` | `{"borrower_name":"Alex"}` | Confirm the referenced pending borrowing |
| `GET /api/borrowings/history` | None | `{"borrowings":[Borrowing]}`, oldest first |

Collection search and filtering run over the returned copies. The current view uses the details in the collection response.

The `BookCopy` format follows the plan. `isbn` is optional. Supported statuses are `available`, `borrowed` and `awaiting_borrower_name`.

```json
{
  "book_id": 1,
  "copy_id": 103,
  "title": "Atomic Habits",
  "author": "James Clear",
  "weight_g": 350,
  "status": "available",
  "location": { "bookcase": "Bookcase A", "shelf": 1, "section": "A", "section_id": 1 }
}
```

A `Bookcase` contains shelves, and each shelf contains its sections. The section fields `previous_g`, `delta_g` and `review_required` are optional.

```json
{
  "id": 1,
  "name": "Bookcase A",
  "shelves": [
    {
      "number": 1,
      "sections": [
        {
          "id": 1,
          "side": "A",
          "weight_g": 1200,
          "previous_g": 1550,
          "delta_g": -350,
          "led_on": false,
          "review_required": false
        }
      ]
    }
  ]
}
```

A `Borrowing` includes the book and its location at the time of removal. `borrower_name` and `returned_at` are nullable. `removal_method` and `return_method` are optional. The backend closes the borrowing on return, including when the name was still pending.

```json
{
  "id": 42,
  "copy_id": 103,
  "title": "Atomic Habits",
  "location": { "bookcase": "Bookcase A", "shelf": 1, "section": "A", "section_id": 1 },
  "borrower_name": null,
  "removed_at": "2026-12-10T12:00:00Z",
  "returned_at": null
}
```

### Admin endpoints

This draft assumes `POST /api/admin/login` accepts `email` and `password` and returns `{"access_token":"…"}`. The client keeps the token in memory and sends it as `Authorization: Bearer …` on protected requests. The backend validates authorization on each protected endpoint. Signing out clears the in-memory token.

| Method and path | Request | Response |
| --- | --- | --- |
| `POST /api/admin/books` | `title`, `author`, `isbn`, `section_id` | `{"copy_id":103}` |
| `PATCH /api/admin/book-copies/:id` | `title`, `author`, `isbn`, `section_id`, `weight_g` | Acknowledge update |
| `DELETE /api/admin/book-copies/:id` | None | Archive the copy and preserve its history |
| `POST /api/admin/bookcases` | `{"name":"Bookcase B"}` | Acknowledge creation |
| `POST /api/admin/bookcases/:id/shelves` | None | Acknowledge creation of a shelf with sections A and B |
| `GET /api/admin/devices` | None | `{"devices":[{"device_id":"sensor_01","section_id":1,"online":true}]}` |
| `GET /api/admin/events` | None | `{"events":[{"kind":"Weight review","text":"Several copies match","time":"2026-12-10T12:00:00Z"}]}` |

For registration the API mode submits catalog details and a section ID. The backend derives the copy weight from stable readings and rejects requests where it cannot establish a valid difference. Agree on how the backend identifies those readings before hardware integration. Hardware simulation, manual simulation review, renaming bookcases and switching off LEDs manually are available in demo mode.
