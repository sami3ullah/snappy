//
//  SnappyProvisioningClient.swift
//  leanring-buddy
//
//  The Shell's client for the Sidecar's Provisioning routes (issue 09, ADR-0009):
//  `POST /provision` to start the one-click download of the local model weights,
//  `GET /provision-status` to poll live progress for the onboarding progress bar,
//  and `POST /provision-cancel` to stop an in-flight run (partial downloads are kept
//  for resume). Every call returns the decoded `SnappyProvisioningStatus` the routes
//  echo back, so the caller drives its UI off one shape.
//
//  This is a thin transport wrapper; the machinery lives in the Sidecar. It holds no
//  polling loop of its own - `CompanionManager` owns that so it can publish updates
//  on the main actor.
//

import Foundation

/// Talks to the Sidecar's three Provisioning routes over HTTP.
struct SnappyProvisioningClient {
    /// The Endpoint Contract base URL (the local Sidecar, e.g. `http://127.0.0.1:8765`).
    let endpointBaseURL: String
    let urlSession: URLSession

    init(endpointBaseURL: String, urlSession: URLSession = .shared) {
        self.endpointBaseURL = endpointBaseURL
        self.urlSession = urlSession
    }

    enum ProvisioningClientError: Error {
        case invalidEndpointURL
        case unexpectedResponse(statusCode: Int)
    }

    /// Starts provisioning the default all-local set of Runtimes (the "Set up local
    /// mode" one-click). An empty body means "all Runtimes", matching the Sidecar's
    /// default; the Sidecar answers `202` with the initial running status.
    func startProvisioning() async throws -> SnappyProvisioningStatus {
        try await send(path: "/provision", httpMethod: "POST", acceptedStatusCodes: [200, 202])
    }

    /// Fetches the current run's live progress for the progress bar.
    func fetchProvisioningStatus() async throws -> SnappyProvisioningStatus {
        try await send(path: "/provision-status", httpMethod: "GET", acceptedStatusCodes: [200])
    }

    /// Requests cancellation of the in-flight run. The Sidecar answers with the
    /// (now cancelling/cancelled) status.
    func cancelProvisioning() async throws -> SnappyProvisioningStatus {
        try await send(path: "/provision-cancel", httpMethod: "POST", acceptedStatusCodes: [200])
    }

    private func send(
        path: String,
        httpMethod: String,
        acceptedStatusCodes: Set<Int>
    ) async throws -> SnappyProvisioningStatus {
        guard let requestURL = URL(string: "\(endpointBaseURL)\(path)") else {
            throw ProvisioningClientError.invalidEndpointURL
        }
        var request = URLRequest(url: requestURL)
        request.httpMethod = httpMethod

        let (data, response) = try await urlSession.data(for: request)
        guard let httpResponse = response as? HTTPURLResponse,
              acceptedStatusCodes.contains(httpResponse.statusCode) else {
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw ProvisioningClientError.unexpectedResponse(statusCode: statusCode)
        }
        return try JSONDecoder().decode(SnappyProvisioningStatus.self, from: data)
    }
}
