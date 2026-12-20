import SwiftUI

@main
struct Fixture: App {
    var body: some Scene {
        WindowGroup { Screen() }
    }
}

struct Screen: View {
    @State private var count = 0
    @State private var text = ""
    @FocusState private var entryFocused: Bool
    @State private var animate = true
    private func recordInput() {
        let state = ["focused": entryFocused ? "yes" : "no", "text": text]
        guard let data = try? JSONEncoder().encode(state) else { return }
        try? data.write(to: URL.documentsDirectory.appending(path: "keyboard.json"), options: .atomic)
    }
    var body: some View {
        VStack(spacing: 12) {
            Button("Tap \(count)") { count += 1 }
                .accessibilityIdentifier("counter")
            Rectangle().fill(count.isMultiple(of: 2) ? Color.blue : Color.orange)
                .frame(height: 48)
            TextField("Type here", text: $text)
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                .accessibilityIdentifier("entry")
                .focused($entryFocused)
            Button(animate ? "Stop motion" : "Start motion") { animate.toggle() }
                .accessibilityIdentifier("motion")
            if animate {
                TimelineView(.animation) { clock in
                    Canvas { context, size in
                        let x = clock.date.timeIntervalSinceReferenceDate
                            .truncatingRemainder(dividingBy: 2) / 2 * size.width
                        context.fill(Path(CGRect(x: x, y: 0, width: 24, height: size.height)), with: .color(.purple))
                    }
                }.frame(height: 44)
            }
            ScrollView {
                VStack {
                    ForEach(0..<40) { line in
                        Text("Row \(line)")
                            .frame(maxWidth: .infinity, minHeight: 42)
                            .accessibilityIdentifier("row-\(line)")
                    }
                }
            }.accessibilityIdentifier("rows")
        }.padding(16)
            .onAppear { recordInput() }
            .task { entryFocused = true }
            .onChange(of: entryFocused) { recordInput() }
            .onChange(of: text) { recordInput() }
    }
}
