//
//  SnappyModelUpdatesClient.swift
//  leanring-buddy
//
//  The Shell's client for the Sidecar's explicit model-update routes (issue 11,
//  ADR-0009):
//    - `GET /model-updates` to learn which installed models have a newer version
//      available. This only reads a comparison; it never triggers a download, which
//      is what lets the app say "an update is available" without spending bandwidth.
//    - `POST /model-update-apply` to explicitly opt into an update. The Sidecar
//      downloads the newer version through the shared Provisioning path and echoes
//      back a `SnappyProvisioningStatus`, so the caller polls the same
//      `GET /provision-status` progress the onboarding download uses.
//
//  A thin transport wrapper; the machinery lives in the Sidecar. It owns no polling
//  loop - the caller drives progress off `SnappyProvisioningClient`.
//

import Foundation

/// Talks to the Sidecar's two explicit model-update routes over HTTP.
struct SnappyModelUpdatesClient {
    /// The Endpoint Contract base URL (the local Sidecar, e.g. `http://127.0.0.1:8765`).
    let endpointBaseURL: String
    let urlSession: URLSession

    init(endpointBaseURL: String, urlSession: URLSession = .shared) {
        self.endpointBaseURL = endpointBaseURL
        self.urlSession = urlSession
    }

    enum ModelUpdatesClientError: Error {
        case invalidEndpointURL
        case unexpectedResponse(statusCode: Int)
    }

    /// Fetches the currently-available updates. Read-only: this never starts a
    /// download, so calling it costs nothing but a status check.
    func fetchAvailableUpdates() async throws -> [SnappyModelUpdate] {
        guard let requestURL = URL(string: "\(endpointBaseURL)/model-updates") else {
            throw ModelUpdatesClientError.invalidEndpointURL
        }
        var request = URLRequest(url: requestURL)
        request.httpMethod = "GET"

        let (data, response) = try await urlSession.data(for: request)
        guard let httpResponse = response as? HTTPURLResponse, httpResponse.statusCode == 200 else {
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw ModelUpdatesClientError.unexpectedResponse(statusCode: statusCode)
        }
        return try JSONDecoder().decode(SnappyModelUpdatesResponse.self, from: data).updates
    }

    /// Explicitly opts into the update for one Runtime. The Sidecar starts the
    /// download through Provisioning and answers `202` with the initial running
    /// status; the pin advances only once the newer version verifies.
    func applyUpdate(runtimeId: String) async throws -> SnappyProvisioningStatus {
        guard let requestURL = URL(string: "\(endpointBaseURL)/model-update-apply") else {
            throw ModelUpdatesClientError.invalidEndpointURL
        }
        var request = URLRequest(url: requestURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["runtimeId": runtimeId])

        let (data, response) = try await urlSession.data(for: request)
        guard let httpResponse = response as? HTTPURLResponse,
              [200, 202].contains(httpResponse.statusCode) else {
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw ModelUpdatesClientError.unexpectedResponse(statusCode: statusCode)
        }
        return try JSONDecoder().decode(SnappyProvisioningStatus.self, from: data)
    }
}
