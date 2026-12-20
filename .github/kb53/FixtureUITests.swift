import XCTest

final class FixtureUITests: XCTestCase {
    @MainActor
    func testPanelInput() throws {
        let app = XCUIApplication(bundleIdentifier: "org.nakama.kb53.fixture")
        app.activate()
        let dir = URL.documentsDirectory
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let inbox = dir.appending(path: "input")
        let output = dir.appending(path: "output")
        let ready = dir.appending(path: "ready")
        func report(_ message: String) throws {
            try message.write(to: output, atomically: true, encoding: .utf8)
        }
        try "ready".write(to: ready, atomically: true, encoding: .utf8)
        let stop = Date().addingTimeInterval(135)
        while Date() < stop {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            guard let command = try? String(contentsOf: inbox, encoding: .utf8) else { continue }
            try FileManager.default.removeItem(at: inbox)
            let fields = command.split(separator: " ").map(String.init)
            guard let action = fields.first else { continue }
            let started = Date()
            func duration() -> Int { Int(-started.timeIntervalSinceNow * 1000) }
            switch action {
            case "tap":
                guard fields.count == 3, let x = Double(fields[1]), let y = Double(fields[2]) else {
                    XCTFail("Malformed coordinate"); continue
                }
                app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)).tap()
            case "motion":
                app.buttons["motion"].tap()
            case "scroll":
                app.scrollViews["rows"].swipeUp()
                XCTAssertTrue(app.staticTexts["row-10"].isHittable)
            case "text":
                let entry = app.textFields["entry"]
                entry.tap()
                entry.typeText("Nakama 53")
                XCTAssertEqual(entry.value as? String, "Nakama 53")
                entry.typeText(XCUIKeyboardKey.delete.rawValue)
                XCTAssertEqual(entry.value as? String, "Nakama 5")
            case "home":
                XCUIDevice.shared.press(.home)
                XCTAssertNotEqual(app.state, .runningForeground)
            case "finish":
                try report("finish 0")
                return
            default:
                XCTFail("Unknown input")
            }
            try report("\(action) \(duration())")
        }
        XCTFail("Timed out waiting for the host")
    }
}
