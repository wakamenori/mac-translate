import AppKit
import Observation
import SwiftUI

struct KbdBadge: View {
  let text: String
  let theme: YakusuTheme
  var active: Bool = false

  var body: some View {
    Text(text)
      .font(.system(size: 10, weight: .medium, design: .monospaced))
      .foregroundStyle(active ? theme.accent : theme.ink2)
      .padding(.horizontal, 5)
      .padding(.vertical, 1.5)
      .overlay(
        RoundedRectangle(cornerRadius: 4, style: .continuous)
          .stroke(active ? theme.accent.opacity(0.32) : theme.lineStrong, lineWidth: 1)
      )
  }
}

@MainActor
@Observable
final class HoverTracker {
  var isHovered = false
}

struct HeaderPillButton: View {
  let title: String
  var kbd: String? = nil
  var active: Bool = false
  var accentStyle: Bool = false
  let theme: YakusuTheme
  let action: () -> Void

  private let hover = HoverTracker()

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Text(title)
          .font(.system(size: 11.5, weight: .medium))
        if let kbd {
          KbdBadge(text: kbd, theme: theme, active: active)
        }
      }
      .foregroundStyle(
        (active || accentStyle) ? theme.accent : (hover.isHovered ? theme.ink : theme.ink2)
      )
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(
            (active || accentStyle)
              ? theme.accentSoft
              : (hover.isHovered ? theme.surface : Color.clear)
          )
      )
      .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
    .buttonStyle(.plain)
    .onHover { hovering in
      hover.isHovered = hovering
    }
  }
}

struct HeaderIconButton: View {
  let systemName: String
  let helpText: String
  let theme: YakusuTheme
  let action: () -> Void

  private let hover = HoverTracker()

  var body: some View {
    Button(action: action) {
      Image(systemName: systemName)
        .font(.system(size: 13, weight: .regular))
        .foregroundStyle(hover.isHovered ? theme.ink : theme.muted)
        .frame(width: 28, height: 28)
        .background(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .fill(hover.isHovered ? theme.surface : Color.clear)
        )
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
    .buttonStyle(.plain)
    .help(helpText)
    .onHover { hovering in
      hover.isHovered = hovering
    }
  }
}

struct ProgressSweepBar: View {
  let active: Bool
  let theme: YakusuTheme

  var body: some View {
    GeometryReader { proxy in
      let barWidth = proxy.size.width * 0.36
      ZStack(alignment: .leading) {
        Color.clear
        if active {
          TimelineView(.animation) { context in
            let phase =
              context.date.timeIntervalSinceReferenceDate
              .truncatingRemainder(dividingBy: 1.25) / 1.25
            let offset = -barWidth + (proxy.size.width + barWidth) * phase
            Rectangle()
              .fill(theme.accent)
              .frame(width: barWidth, height: 2)
              .offset(x: offset)
          }
        }
      }
    }
    .frame(height: 2)
    .clipped()
  }
}

/// Configures the hosting NSWindow to match Electron's `titleBarStyle: 'hiddenInset'` look.
struct WindowChromeConfigurator: NSViewRepresentable {
  let backgroundHex: UInt32

  func makeNSView(context: Context) -> NSView {
    let view = NSView()
    DispatchQueue.main.async {
      configure(window: view.window)
    }
    return view
  }

  func updateNSView(_ nsView: NSView, context: Context) {
    DispatchQueue.main.async {
      configure(window: nsView.window)
    }
  }

  @MainActor
  private func configure(window: NSWindow?) {
    guard let window else { return }
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.styleMask.insert(.fullSizeContentView)
    window.isMovableByWindowBackground = false
    window.backgroundColor = NSColor(hex: backgroundHex)
    window.toolbarStyle = .unifiedCompact
  }
}
