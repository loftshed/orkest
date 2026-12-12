import QtQuick
import QtQuick.Controls as QQC2
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import org.kde.plasma.components as PlasmaComponents
import org.kde.plasma.plasma5support as Plasma5Support

PlasmoidItem {
    id: root

    property var snapshot: null
    property bool refreshing: false
    property bool iconOnly: true
    property string openAccount: ""
    property string failure: ""
    readonly property var accounts: snapshot ? snapshot.accounts : []
    readonly property bool vertical: Plasmoid.formFactor === PlasmaCore.Types.Vertical
    readonly property string summary: accounts.length ? accounts.map(function(account) {
        return account.short + " " + accountReading(account);
    }).join(vertical ? "\n" : " · ") : "Monitor"
    readonly property string hoverDetails: accounts.length ? accounts.map(function(account) {
        const windows = (account.windows || []).map(function(w) {
            return w.label + " " + Math.floor(w.remainingPct) + "%";
        }).join(", ");
        const credit = account.credits ? account.credits.text : "";
        return account.label + ": " + ([windows, credit].filter(Boolean).join(" · ") || "Unavailable")
            + (account.ok === false && (windows || credit) ? " (stale)" : "");
    }).join("\n") : "Click for quota and balances"

    preferredRepresentation: compactRepresentation
    toolTipMainText: "Monitor"
    toolTipSubText: failure || hoverDetails

    function accountReading(account) {
        const headline = account.headline;
        if (!headline || headline.text === "?") return "—";
        const value = headline.unit ? headline.text : headline.text + "%";
        return value + (account.ok === false ? " !" : "");
    }

    function refresh(force) {
        if (refreshing) return;
        refreshing = true;
        failure = "";
        runner.connectSource('"$HOME/.local/bin/monitor" json' + (force ? " --refresh" : ""));
    }

    function resetText(window) {
        if (!window.resetsAt) return "Reset time unavailable";
        return "Resets " + new Date(window.resetsAt).toLocaleString(Qt.locale(), Locale.ShortFormat);
    }

    function quotaColor(window) {
        if (window.exhausted || window.blockedBy) return Kirigami.Theme.negativeTextColor;
        if (window.remainingPct < 20) return Kirigami.Theme.neutralTextColor;
        return Kirigami.Theme.positiveTextColor;
    }

    Plasma5Support.DataSource {
        id: runner
        engine: "executable"
        connectedSources: []
        onNewData: function(sourceName, data) {
            disconnectSource(sourceName);
            root.refreshing = false;
            if (data["exit code"] !== 0) {
                root.failure = "Could not read quota. Check that monitor is installed.";
                return;
            }
            try {
                const value = JSON.parse(data.stdout);
                if (value.schema !== "monitor.snapshot.v1" || !Array.isArray(value.accounts)) {
                    throw new Error("Unsupported quota response");
                }
                root.snapshot = value;
            } catch (error) {
                root.failure = "Could not read quota data: " + error.message;
            }
        }
    }

    Timer {
        interval: 120000
        repeat: true
        running: true
        onTriggered: root.refresh(false)
    }
    Component.onCompleted: refresh(false)

    compactRepresentation: PlasmaComponents.ToolButton {
        icon.name: root.iconOnly ? "office-chart-bar" : ""
        text: root.iconOnly ? "" : root.summary
        display: root.iconOnly ? QQC2.AbstractButton.IconOnly : QQC2.AbstractButton.TextOnly
        font.bold: true
        Accessible.name: "Monitor: " + root.summary
        Layout.minimumWidth: root.vertical || root.iconOnly ? 0 : implicitWidth
        Layout.preferredWidth: implicitWidth
        onClicked: root.expanded = !root.expanded
    }

    fullRepresentation: ColumnLayout {
        Layout.minimumWidth: Kirigami.Units.gridUnit * 15
        Layout.preferredWidth: Kirigami.Units.gridUnit * 18
        Layout.minimumHeight: Kirigami.Units.gridUnit * 12
        Layout.preferredHeight: Kirigami.Units.gridUnit * (root.openAccount ? 23 : 14)
        spacing: Kirigami.Units.smallSpacing

        RowLayout {
            Layout.fillWidth: true
            Layout.margins: Kirigami.Units.smallSpacing
            Kirigami.Heading {
                text: "Monitor"
                level: 3
                Layout.fillWidth: true
            }
            QQC2.BusyIndicator {
                running: root.refreshing
                visible: running
                implicitWidth: Kirigami.Units.iconSizes.smallMedium
                implicitHeight: implicitWidth
            }
            PlasmaComponents.ToolButton {
                icon.name: root.iconOnly ? "view-visible" : "office-chart-bar"
                text: root.iconOnly ? "Show Numbers" : "Icon Only"
                onClicked: root.iconOnly = !root.iconOnly
            }
            PlasmaComponents.ToolButton {
                icon.name: "view-refresh"
                text: "Refresh"
                enabled: !root.refreshing
                onClicked: root.refresh(true)
            }
        }

        QQC2.ScrollView {
            Layout.fillWidth: true
            Layout.fillHeight: true
            contentWidth: availableWidth
            QQC2.ScrollBar.horizontal.policy: QQC2.ScrollBar.AlwaysOff

            ColumnLayout {
                width: parent.width
                spacing: Kirigami.Units.smallSpacing

                PlasmaComponents.Label {
                    Layout.fillWidth: true
                    Layout.margins: Kirigami.Units.largeSpacing
                    visible: root.failure.length > 0
                    text: root.failure + (root.snapshot ? " Showing the previous reading." : "")
                    color: Kirigami.Theme.negativeTextColor
                    wrapMode: Text.Wrap
                }

                Repeater {
                    model: root.accounts
                    delegate: ColumnLayout {
                        id: accountSection
                        required property var modelData
                        readonly property bool detailsOpen: root.openAccount === modelData.id
                        Layout.fillWidth: true
                        Layout.leftMargin: Kirigami.Units.smallSpacing
                        Layout.rightMargin: Kirigami.Units.smallSpacing
                        spacing: Kirigami.Units.smallSpacing

                        QQC2.ItemDelegate {
                            Layout.fillWidth: true
                            text: accountSection.modelData.label
                            Accessible.name: text + " · " + root.accountReading(accountSection.modelData)
                            highlighted: accountSection.detailsOpen
                            onClicked: root.openAccount = accountSection.detailsOpen ? "" : accountSection.modelData.id
                            contentItem: RowLayout {
                                PlasmaComponents.Label {
                                    Layout.fillWidth: true
                                    text: accountSection.modelData.label
                                    elide: Text.ElideRight
                                }
                                PlasmaComponents.Label {
                                    text: root.accountReading(accountSection.modelData)
                                    font.bold: true
                                }
                                Kirigami.Icon {
                                    source: accountSection.detailsOpen ? "go-up-symbolic" : "go-down-symbolic"
                                    implicitHeight: Kirigami.Units.iconSizes.small
                                    implicitWidth: implicitHeight
                                }
                            }
                        }
                        PlasmaComponents.Label {
                            Layout.fillWidth: true
                            visible: accountSection.detailsOpen && accountSection.modelData.ok === false
                            text: accountSection.modelData.error || "Quota unavailable"
                            wrapMode: Text.Wrap
                            color: Kirigami.Theme.neutralTextColor
                        }
                        PlasmaComponents.Label {
                            visible: accountSection.detailsOpen && accountSection.modelData.ok === false
                                && (accountSection.modelData.windows.length > 0 || accountSection.modelData.credits)
                            text: "Showing the last successful reading"
                            color: Kirigami.Theme.neutralTextColor
                        }
                        Repeater {
                            model: accountSection.detailsOpen ? accountSection.modelData.windows : []
                            delegate: ColumnLayout {
                                id: quota
                                required property var modelData
                                Layout.fillWidth: true
                                spacing: Kirigami.Units.smallSpacing
                                RowLayout {
                                    Layout.fillWidth: true
                                    PlasmaComponents.Label {
                                        Layout.fillWidth: true
                                        text: quota.modelData.label
                                        elide: Text.ElideRight
                                    }
                                    PlasmaComponents.Label {
                                        text: Math.floor(quota.modelData.remainingPct) + "% left"
                                        color: root.quotaColor(quota.modelData)
                                        font.bold: true
                                    }
                                }
                                PlasmaComponents.Label {
                                    Layout.fillWidth: true
                                    text: root.resetText(quota.modelData)
                                    opacity: 0.7
                                    wrapMode: Text.Wrap
                                }
                                PlasmaComponents.Label {
                                    visible: Boolean(quota.modelData.blockedBy)
                                    text: "Unavailable until the " + quota.modelData.blockedBy + " limit resets"
                                    color: Kirigami.Theme.negativeTextColor
                                    Layout.fillWidth: true
                                    wrapMode: Text.Wrap
                                }
                            }
                        }
                        PlasmaComponents.Label {
                            readonly property var credits: accountSection.modelData.credits
                            Layout.fillWidth: true
                            visible: accountSection.detailsOpen && Boolean(credits)
                            wrapMode: Text.Wrap
                            text: credits ? credits.text + " left" + (credits.resetDate ? " · plan resets " + credits.resetDate : "") : ""
                        }
                        Repeater {
                            model: accountSection.detailsOpen && accountSection.modelData.provider === "kiro"
                                ? (accountSection.modelData.notes || []) : []
                            delegate: PlasmaComponents.Label {
                                required property string modelData
                                Layout.fillWidth: true
                                wrapMode: Text.Wrap
                                text: modelData
                                opacity: 0.8
                            }
                        }
                        Kirigami.Separator { Layout.fillWidth: true }
                    }
                }

                PlasmaComponents.Label {
                    Layout.fillWidth: true
                    Layout.margins: Kirigami.Units.largeSpacing
                    text: root.snapshot ? "Updated " + new Date(root.snapshot.generatedAt).toLocaleTimeString()
                        : "Reading quotas…"
                    opacity: 0.7
                }
            }
        }
    }
}
