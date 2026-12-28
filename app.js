(function () {
  "use strict";

  var APP_VERSION = "6.42.0"; // bump alongside CHANGELOG.md on each meaningful commit

  var DEFAULT_TITLE = document.title;

  var CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vRfeg4mWGWZgOc5ZC-84iBQP3XM4TBopECjBg8moFHmKj0pfOCID05iSC2Xfmf3Y4X8W5PP5r_GCY7a/pub?gid=1998671230&single=true&output=csv";

  // Published catalog snapshot (Firestore `videos` collection, written by
  // the admin panel's Publish button / scripts/publish-snapshot.js) -- the
  // public site reads this instead of the CSV above, so per-visitor cost
  // stays one cheap cacheable GET regardless of how much admin write
  // traffic happens. Storage rules make this path publicly readable, so no
  // download token is needed in the URL.
  var SNAPSHOT_URL = "https://firebasestorage.googleapis.com/v0/b/mvg-library.firebasestorage.app/o/catalog%2Fsnapshot.json?alt=media";

  // Rough decompressed size of the snapshot, used only to drive the loading
  // bar's percentage (see fetchJsonWithProgress) -- doesn't need to be exact,
  // just close enough that the bar reaches ~100% around when the fetch
  // actually finishes. Bump occasionally as the catalog grows.
  var SNAPSHOT_APPROX_BYTES = 24000000;


  // Ad slideshow, sourced from a small published sheet -- columns: Seconds
  // (how long that ad shows before advancing), Image, Link.
  var TOP_AD_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vRfeg4mWGWZgOc5ZC-84iBQP3XM4TBopECjBg8moFHmKj0pfOCID05iSC2Xfmf3Y4X8W5PP5r_GCY7a/pub?gid=1259061390&single=true&output=csv";
  var TOP_AD_DEFAULT_SECONDS = 6;

  // Google Apps Script Web App bound to the "Submissions" tab.
  var SUBMIT_WEBAPP_URL = "https://script.google.com/macros/s/AKfycbw6gTzYbfWEKoceJofWrgTnmfnk0S0DHnPWN6owX0YlsqrvN4DqdyYCVC_WNzsDdnYb/exec";

  // Client-side Firebase config -- safe to be public; Firestore's security
  // rules (not this config) are what actually gate access.
  var firebaseConfig = {
    apiKey: "AIzaSyAStHfrJ9NwLfaIclL9ODHFchxMm5MBlMw",
    authDomain: "mvg-library.firebaseapp.com",
    projectId: "mvg-library",
    storageBucket: "mvg-library.firebasestorage.app",
    messagingSenderId: "231351803618",
    appId: "1:231351803618:web:abc5015bccc8361296c8bb",
    measurementId: "G-GS1TQ1CXRZ"
  };
  firebase.initializeApp(firebaseConfig);
  var auth = firebase.auth();
  var db = firebase.firestore();
  // Used only by the prepaid vote-credit wallet (createWalletCheckout /
  // castVoteWithCredit in functions/index.js) -- not called anywhere yet,
  // since voting itself is still free. See the "Vote Credits" row in
  // Settings.
  var functionsClient = firebase.functions();

  var googleProvider = new firebase.auth.GoogleAuthProvider();
  var currentUser = null;
  // Opt-in: whether to attach this person's display name to a vote (see
  // voteEvents/topVoter/latestVoter) -- off by default, loaded from
  // users/{uid}.showVoterName in syncFromFirestore(), toggled in Settings.
  var showVoterName = false;
  // Prepaid "vote credit" wallet balance -- see users/{uid}.voteCredits,
  // loaded read-only in syncFromFirestore() (never written by the client;
  // firestore.rules blocks that -- only the Functions' Admin SDK access
  // can). Not spent anywhere yet since voting is still free; this is just
  // the balance shown in Settings.
  var voteCredits = 0;
  var voteCreditsUnsub = null;
  // Lemon Squeezy redirects back to this page after a successful Checkout
  // (see createWalletCheckout's successUrl in functions/index.js -- there's
  // no redirect on cancel, only on payment) -- the query param is
  // stripped immediately so a refresh doesn't re-show the message, and
  // openVoteModal() surfaces it the first time the Vote modal opens after
  // redirect (auto-triggered below, right after auth.onAuthStateChanged
  // resolves).
  var walletPurchaseResult = null;
  (function () {
    var params = new URLSearchParams(location.search);
    if (!params.has("walletPurchase")) return;
    walletPurchaseResult = params.get("walletPurchase");
    params.delete("walletPurchase");
    var newSearch = params.toString();
    history.replaceState(null, "", location.pathname + (newSearch ? "?" + newSearch : "") + location.hash);
  })();
  // Chosen at first sign-in (see openUsernamePromptModal(), skippable) or
  // anytime after in Settings -- users/{uid}.username. Preferred over the
  // raw Google account displayName when attaching a name to a vote, since
  // it's something the person actually picked for this purpose.
  var currentUsername = null;
  var usernamePromptShown = false;

  // "Report issue" opens this Google Form pre-filled with the entry's own data.
  // Entry IDs read directly from the form's own field definitions.
  var REPORT_FORM_BASE = "https://docs.google.com/forms/d/e/1FAIpQLSe_URC6V6a8G2jDNond69uklAdGHPpXn2oezJpoOTObjqGT8g/viewform";
  var REPORT_FORM_ENTRIES = {
    rowNum: "entry.1971155431",
    artist: "entry.1092668461",
    song: "entry.332338301",
    youtube: "entry.234972007"
  };

  // Fire-and-forget alongside the Google Form (which keeps working exactly
  // as before -- this never blocks or delays it opening) -- lets the new
  // admin Reports page show an at-a-glance list without leaving the site
  // to check the Form's spreadsheet. Reporting doesn't require sign-in,
  // same as the Form itself, so reporterUid is nullable.
  function writeReportRecord(rowNum) {
    var row = state.rows.filter(function (r) { return r.rowNum === rowNum; })[0];
    db.collection("reports").add({
      rowNum: rowNum,
      artist: (row && row.artist) || "",
      song: (row && row.song) || "",
      reporterUid: currentUser ? currentUser.uid : null,
      status: "open",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).catch(function (err) {
      console.error("Logging report failed:", err);
    });
  }

  function reportFormUrl(row) {
    var params = new URLSearchParams();
    params.set("usp", "pp_url");
    params.set(REPORT_FORM_ENTRIES.rowNum, row.rowNum || "");
    params.set(REPORT_FORM_ENTRIES.artist, row.artist || "");
    params.set(REPORT_FORM_ENTRIES.song, row.song || "");
    params.set(REPORT_FORM_ENTRIES.youtube, row.youtube || "");
    return REPORT_FORM_BASE + "?" + params.toString();
  }

  var JUMP_LETTERS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

  var els = {
    status: document.getElementById("status"),
    loadingBar: document.getElementById("loadingBar"),
    loadingBarFill: document.getElementById("loadingBarFill"),
    loadingBanner: document.getElementById("loadingBanner"),
    loadingBannerText: document.getElementById("loadingBannerText"),
    loadingBannerPercent: document.getElementById("loadingBannerPercent"),
    results: document.getElementById("results"),
    searchSelectionBar: document.getElementById("searchSelectionBar"),
    searchSelectionCount: document.getElementById("searchSelectionCount"),
    searchSelectAllBtn: document.getElementById("searchSelectAllBtn"),
    searchSelectClearBtn: document.getElementById("searchSelectClearBtn"),
    searchSelectionActionsBtn: document.getElementById("searchSelectionActionsBtn"),
    searchSelectionMenu: document.getElementById("searchSelectionMenu"),
    searchSelectionFavBtn: document.getElementById("searchSelectionFavBtn"),
    searchSelectionAddPlaylistBtn: document.getElementById("searchSelectionAddPlaylistBtn"),
    searchSelectionSaveNewBtn: document.getElementById("searchSelectionSaveNewBtn"),
    searchSelectionPlayBtn: document.getElementById("searchSelectionPlayBtn"),
    searchSelectionBulkEditBtn: document.getElementById("searchSelectionBulkEditBtn"),
    searchSelectionBulkDeleteBtn: document.getElementById("searchSelectionBulkDeleteBtn"),
    bulkEditModal: document.getElementById("bulkEditModal"),
    bulkEditTitle: document.getElementById("bulkEditTitle"),
    bulkEditFlags: document.getElementById("bulkEditFlags"),
    bulkEditGenre: document.getElementById("bulkEditGenre"),
    bulkEditCancelBtn: document.getElementById("bulkEditCancelBtn"),
    bulkEditSaveBtn: document.getElementById("bulkEditSaveBtn"),
    bulkEditStatus: document.getElementById("bulkEditStatus"),
    search: document.getElementById("search"),
    tabs: Array.prototype.slice.call(document.querySelectorAll(".tab")),
    jumpTop: document.getElementById("jumpNavTop"),
    jumpBottom: document.getElementById("jumpNavBottom"),
    resultsViewListBtn: document.getElementById("resultsViewListBtn"),
    resultsViewGridBtn: document.getElementById("resultsViewGridBtn"),
    videoEmbed: document.getElementById("videoEmbed"),
    videoBox: document.getElementById("videoEmbedBox"),
    categoryFilters: document.getElementById("categoryFilters"),
    subtitleStats: document.getElementById("subtitleStats"),
    controls: document.querySelector(".controls"),
    adPlaceholder: document.querySelector(".ad-placeholder"),
    yearFilter: document.getElementById("yearFilter"),
    genreFilter: document.getElementById("genreFilter"),
    tvGenreGrid: document.getElementById("tvGenreGrid"),
    tvYearDial: document.getElementById("tvYearDial"),
    mvgOnlyLabel: document.getElementById("mvgOnlyLabel"),
    mvgOnlyTip: document.getElementById("mvgOnlyTip"),
    genreTip: document.getElementById("genreTip"),
    countryFilter: document.getElementById("countryFilter"),
    mvgOnlyToggle: document.getElementById("mvgOnlyToggle"),
    filtersGroup: document.getElementById("filtersGroup"),
    tvModal: document.getElementById("tvModal"),
    tvFsRoot: document.getElementById("tvFsRoot"),
    tvSidePanel: document.getElementById("tvSidePanel"),
    tvSidePanelSlot: document.getElementById("tvSidePanelSlot"),
    tvSidePanelControls: document.getElementById("tvSidePanelControls"),
    tvSidePanelRow1: document.getElementById("tvSidePanelRow1"),
    tvSidePanelRow2: document.getElementById("tvSidePanelRow2"),
    tvSidePanelRow2Group: document.getElementById("tvSidePanelRow2Group"),
    tvSidePanelRow3: document.getElementById("tvSidePanelRow3"),
    tvPlaybackControls: document.getElementById("tvPlaybackControls"),
    filtersRowRight: document.getElementById("filtersRowRight"),
    tvMobileReportSlot: document.getElementById("tvMobileReportSlot"),
    tvMobilePowerRow: document.getElementById("tvMobilePowerRow"),
    tvAdPlaceholder: document.getElementById("tvAdPlaceholder"),
    tvFiltersSlot: document.getElementById("tvFiltersSlot"),
    clearFiltersBtn: document.getElementById("clearFiltersBtn"),
    tvSkipBtn: document.getElementById("tvSkipBtn"),
    tvPrevBtn: document.getElementById("tvPrevBtn"),
    tvPlayPauseBtn: document.getElementById("tvPlayPauseBtn"),
    tvMuteBtn: document.getElementById("tvMuteBtn"),
    tvVolumeSlider: document.getElementById("tvVolumeSlider"),
    tvSeekRow: document.getElementById("tvSeekRow"),
    tvSeekBar: document.getElementById("tvSeekBar"),
    tvSeekTime: document.getElementById("tvSeekTime"),
    tvReportLink: document.getElementById("tvReportLink"),
    tvPowerSwitch: document.getElementById("tvPowerSwitch"),
    tvMagnetBtn: document.getElementById("tvMagnetBtn"),
    tvAdminEditBtn: document.getElementById("tvAdminEditBtn"),
    tvAdminDeleteBtn: document.getElementById("tvAdminDeleteBtn"),
    tvAdminCoverBtn: document.getElementById("tvAdminCoverBtn"),
    tvFavBtn: document.getElementById("tvFavBtn"),
    tvVoteBtn: document.getElementById("tvVoteBtn"),
    tvWidenBtn: document.getElementById("tvWidenBtn"),
    tvFullscreenBtn: document.getElementById("tvFullscreenBtn"),
    tvCcBtn: document.getElementById("tvCcBtn"),
    tvShareBtn: document.getElementById("tvShareBtn"),
    tvInfoBtn: document.getElementById("tvInfoBtn"),
    tvInfoPanel: document.getElementById("tvInfoPanel"),
    tvFilterTabs: document.getElementById("tvFilterTabs"),
    tvYearDialRing: document.getElementById("tvYearDialRing"),
    tvYearLever: document.getElementById("tvYearLever"),
    tvYearDragLabel: document.getElementById("tvYearDragLabel"),
    tvCustomPane: document.getElementById("tvCustomPane"),
    lightbox: document.getElementById("lightbox"),
    // Was document.querySelector(".lightbox-panel") -- a bare class query,
    // fragile the moment any OTHER modal reusing that same shared styling
    // class landed earlier in the DOM (which #memberEmailModal did,
    // breaking this silently: syncLightboxDockPosition()'s clip-path math
    // read that wrong, hidden, zero-size panel's rect and clipped the real
    // video invisible while it kept playing audio). getElementById is
    // unambiguous regardless of how many other .lightbox-panel elements
    // exist or where they sit in the document.
    lightboxPanel: document.getElementById("lightboxPanel"),
    lightboxContent: document.getElementById("lightboxContent"),
    tvPanel: document.querySelector("#tvModal .lightbox-panel"),
    latestStrip: document.getElementById("latestStrip"),
    featuredStrip: document.getElementById("featuredStrip"),
    favoritesStrip: document.getElementById("favoritesStrip"),
    myQueueStrip: document.getElementById("myQueueStrip"),
    myQueueTitleBtn: document.getElementById("myQueueTitleBtn"),
    myQueuePlayAll: document.getElementById("myQueuePlayAll"),
    featuredPlayAll: document.getElementById("featuredPlayAll"),
    featuredTitleBtn: document.getElementById("featuredTitleBtn"),
    latestPlayAll: document.getElementById("latestPlayAll"),
    latestTitleBtn: document.getElementById("latestTitleBtn"),
    recentPlayAll: document.getElementById("recentPlayAll"),
    recentTitleBtn: document.getElementById("recentTitleBtn"),
    favoritesPlayAll: document.getElementById("favoritesPlayAll"),
    favoritesTitle: document.getElementById("favoritesTitle"),
    favoritesShareBtn: document.getElementById("favoritesShareBtn"),
    favoritesShareStatus: document.getElementById("favoritesShareStatus"),
    favoritesSeeMoreBtn: document.getElementById("favoritesSeeMoreBtn"),
    openRecentBtn: document.getElementById("openRecentBtn"),
    recentModal: document.getElementById("recentModal"),
    recentModalClose: document.getElementById("recentModalClose"),
    recentList: document.getElementById("recentList"),
    latestSeeMoreBtn: document.getElementById("latestSeeMoreBtn"),
    latestLoadMoreBtn: document.getElementById("latestLoadMoreBtn"),
    featuredSeeMoreBtn: document.getElementById("featuredSeeMoreBtn"),
    spotlightSidebar: document.getElementById("spotlightSidebar"),
    spotlightCards: document.getElementById("spotlightCards"),
    extraPicksSections: document.getElementById("extraPicksSections"),
    viewersChoiceSection: document.getElementById("viewersChoiceSection"),
    viewersChoiceTop2: document.getElementById("viewersChoiceTop2"),
    viewersChoiceRest: document.getElementById("viewersChoiceRest"),
    blogLatestSidebar: document.getElementById("blogLatestSidebar"),
    blogLatestCards: document.getElementById("blogLatestCards"),
    blogLatestExtra: document.getElementById("blogLatestExtra"),
    appFooter: document.getElementById("appFooter"),
    signInBtn: document.getElementById("signInBtn"),
    welcomeGate: document.getElementById("welcomeGate"),
    welcomeGoogleBtn: document.getElementById("welcomeGoogleBtn"),
    welcomeGuestBtn: document.getElementById("welcomeGuestBtn"),
    welcomeGateThumbfield: document.getElementById("welcomeGateThumbfield"),
    welcomeGateMainStage: document.getElementById("welcomeGateMainStage"),
    welcomeGateGenreStage: document.getElementById("welcomeGateGenreStage"),
    welcomeGenrePickGrid: document.getElementById("welcomeGenrePickGrid"),
    welcomeGenreSkipBtn: document.getElementById("welcomeGenreSkipBtn"),
    welcomeGenreContinueBtn: document.getElementById("welcomeGenreContinueBtn"),
    settingsGenrePickGrid: document.getElementById("settingsGenrePickGrid"),
    topBarSignInBtn: document.getElementById("topBarSignInBtn"),
    signOutBtn: document.getElementById("signOutBtn"),
    headerAccount: document.getElementById("headerAccount"),
    headerAvatar: document.getElementById("headerAvatar"),
    headerUserName: document.getElementById("headerUserName"),
    settingsAccountRow: document.getElementById("settingsAccountRow"),
    settingsAccountHint: document.getElementById("settingsAccountHint"),
    settingsSignOutBtn: document.getElementById("settingsSignOutBtn"),
    sidebarHomeBtn: document.getElementById("sidebarHomeBtn"),
    topBarHomeLink: document.getElementById("topBarHomeLink"),
    sidebarTVBtn: document.getElementById("sidebarTVBtn"),
    sidebarFavoritesBtn: document.getElementById("sidebarFavoritesBtn"),
    sidebarPlaylistsBtn: document.getElementById("sidebarPlaylistsBtn"),
    savePlaylistBtn: document.getElementById("savePlaylistBtn"),
    tvPlaylistBtn: document.getElementById("tvPlaylistBtn"),
    tvCropBtn: document.getElementById("tvCropBtn"),
    playlistsPage: document.getElementById("playlistsPage"),
    playlistsMyQueueSection: document.getElementById("playlistsMyQueueSection"),
    playlistsMyQueueName: document.getElementById("playlistsMyQueueName"),
    playlistsMyQueuePlayAll: document.getElementById("playlistsMyQueuePlayAll"),
    playlistsChipRow: document.getElementById("playlistsChipRow"),
    playlistsDefaultChipGroup: document.getElementById("playlistsDefaultChipGroup"),
    playlistsDefaultChips: document.getElementById("playlistsDefaultChips"),
    playlistsCustomChipGroup: document.getElementById("playlistsCustomChipGroup"),
    playlistsCustomChips: document.getElementById("playlistsCustomChips"),
    playlistsEmptyMsg: document.getElementById("playlistsEmptyMsg"),
    playlistsNewBtn: document.getElementById("playlistsNewBtn"),
    sidebarPlaylistsSection: document.getElementById("sidebarPlaylistsSection"),
    sidebarPlaylistsList: document.getElementById("sidebarPlaylistsList"),
    sidebarPlaylistsMoreBtn: document.getElementById("sidebarPlaylistsMoreBtn"),
    playlistPlayerModal: document.getElementById("playlistPlayerModal"),
    playlistPlayerPanel: document.getElementById("playlistPlayerPanel"),
    playlistPlayerVideoFrame: document.getElementById("playlistPlayerVideoFrame"),
    playlistPlayerTarget: document.getElementById("playlistPlayerTarget"),
    playlistPlayerTitle: document.getElementById("playlistPlayerTitle"),
    playlistPlayerTitleActions: document.getElementById("playlistPlayerTitleActions"),
    playlistPlayerSubtitle: document.getElementById("playlistPlayerSubtitle"),
    playlistPlayerTags: document.getElementById("playlistPlayerTags"),
    playlistPlayerCredits: document.getElementById("playlistPlayerCredits"),
    playlistPlayerDesc: document.getElementById("playlistPlayerDesc"),
    playlistPlayerRailName: document.getElementById("playlistPlayerRailName"),
    playlistPlayerRenameBtn: document.getElementById("playlistPlayerRenameBtn"),
    playlistPlayerDeleteBtn: document.getElementById("playlistPlayerDeleteBtn"),
    playlistPlayerPrevBtn: document.getElementById("playlistPlayerPrevBtn"),
    playlistPlayerNextBtn: document.getElementById("playlistPlayerNextBtn"),
    playlistPlayerShuffleBtn: document.getElementById("playlistPlayerShuffleBtn"),
    playlistPlayerRailList: document.getElementById("playlistPlayerRailList"),
    tvCustomList: document.getElementById("tvCustomList"),
    tvChannelPane: document.getElementById("tvChannelPane"),
    tvChannelStatus: document.getElementById("tvChannelStatus"),
    tvChannelComments: document.getElementById("tvChannelComments"),
    addPlaylistPopover: document.getElementById("addPlaylistPopover"),
    addPlaylistList: document.getElementById("addPlaylistList"),
    addPlaylistClose: document.getElementById("addPlaylistClose"),
    addPlaylistNewName: document.getElementById("addPlaylistNewName"),
    addPlaylistCreateBtn: document.getElementById("addPlaylistCreateBtn"),
    sidebarProfilesBtn: document.getElementById("sidebarProfilesBtn"),
    sidebarThumbCheckBtn: document.getElementById("sidebarThumbCheckBtn"),
    sidebarThumbCheckBadge: document.getElementById("sidebarThumbCheckBadge"),
    sidebarMembersBtn: document.getElementById("sidebarMembersBtn"),
    membersPage: document.getElementById("membersPage"),
    membersBackfillBtn: document.getElementById("membersBackfillBtn"),
    membersSearchInput: document.getElementById("membersSearchInput"),
    membersStatus: document.getElementById("membersStatus"),
    membersGrid: document.getElementById("membersGrid"),
    membersEmpty: document.getElementById("membersEmpty"),
    memberEmailModal: document.getElementById("memberEmailModal"),
    memberEmailClose: document.getElementById("memberEmailClose"),
    memberEmailForm: document.getElementById("memberEmailForm"),
    memberEmailToName: document.getElementById("memberEmailToName"),
    memberEmailToAddress: document.getElementById("memberEmailToAddress"),
    memberEmailSubject: document.getElementById("memberEmailSubject"),
    memberEmailBody: document.getElementById("memberEmailBody"),
    memberEmailSendBtn: document.getElementById("memberEmailSendBtn"),
    memberEmailStatus: document.getElementById("memberEmailStatus"),
    sidebarReportsBtn: document.getElementById("sidebarReportsBtn"),
    sidebarReportsBadge: document.getElementById("sidebarReportsBadge"),
    reportsGrid: document.getElementById("reportsGrid"),
    reportsEmpty: document.getElementById("reportsEmpty"),
    sidebarActivityLogBtn: document.getElementById("sidebarActivityLogBtn"),
    activityLogGrid: document.getElementById("activityLogGrid"),
    activityLogEmpty: document.getElementById("activityLogEmpty"),
    thumbCheckPage: document.getElementById("thumbCheckPage"),
    thumbCheckScanBtn: document.getElementById("thumbCheckScanBtn"),
    thumbCheckScanRecentBtn: document.getElementById("thumbCheckScanRecentBtn"),
    thumbCheckSearchAllBtn: document.getElementById("thumbCheckSearchAllBtn"),
    thumbCheckStatus: document.getElementById("thumbCheckStatus"),
    thumbCheckGrid: document.getElementById("thumbCheckGrid"),
    thumbCheckEmpty: document.getElementById("thumbCheckEmpty"),
    navModeWatchBtn: document.getElementById("navModeWatchBtn"),
    navModeConnectBtn: document.getElementById("navModeConnectBtn"),
    profilesPage: document.getElementById("profilesPage"),
    profilesEditBtn: document.getElementById("profilesEditBtn"),
    profilesBrowse: document.getElementById("profilesBrowse"),
    profilesSigninNote: document.getElementById("profilesSigninNote"),
    discoverSection: document.getElementById("discoverSection"),
    discoverGrid: document.getElementById("discoverGrid"),
    discoverSeeMoreBtn: document.getElementById("discoverSeeMoreBtn"),
    profilesGrid: document.getElementById("profilesGrid"),
    profilesFilters: document.getElementById("profilesFilters"),
    profilesSearchInput: document.getElementById("profilesSearchInput"),
    profilesRoleFilter: document.getElementById("profilesRoleFilter"),
    profilesEmptyMsg: document.getElementById("profilesEmptyMsg"),
    profileEditor: document.getElementById("profileEditor"),
    profileEditorBackBtn: document.getElementById("profileEditorBackBtn"),
    profileEditorIntro: document.getElementById("profileEditorIntro"),
    profilesRequestsBtn: document.getElementById("profilesRequestsBtn"),
    profileRequestsBadge: document.getElementById("profileRequestsBadge"),
    profileRequestsView: document.getElementById("profileRequestsView"),
    profileRequestsBackBtn: document.getElementById("profileRequestsBackBtn"),
    profileIncomingRequests: document.getElementById("profileIncomingRequests"),
    profileIncomingEmpty: document.getElementById("profileIncomingEmpty"),
    profileOutgoingRequests: document.getElementById("profileOutgoingRequests"),
    profileOutgoingEmpty: document.getElementById("profileOutgoingEmpty"),
    profileNameInput: document.getElementById("profileNameInput"),
    profileRoleInput: document.getElementById("profileRoleInput"),
    profileBioInput: document.getElementById("profileBioInput"),
    profileReelInput: document.getElementById("profileReelInput"),
    profilePhotoInput: document.getElementById("profilePhotoInput"),
    profilePhotoPreview: document.getElementById("profilePhotoPreview"),
    profileSaveBtn: document.getElementById("profileSaveBtn"),
    profileDeleteBtn: document.getElementById("profileDeleteBtn"),
    profileEditorStatus: document.getElementById("profileEditorStatus"),
    profileClearLocationBtn: document.getElementById("profileClearLocationBtn"),
    profileLocationLabel: document.getElementById("profileLocationLabel"),
    profileLocationMap: document.getElementById("profileLocationMap"),
    topBarSearchInput: document.getElementById("topBarSearchInput"),
    topBarSearchClear: document.getElementById("topBarSearchClear"),
    topBarSettingsBtn: document.getElementById("topBarSettingsBtn"),
    topBarAdminBtn: document.getElementById("topBarAdminBtn"),
    openSubmitBtn: document.getElementById("openSubmitBtn"),
    submitModal: document.getElementById("submitModal"),
    submitClose: document.getElementById("submitClose"),
    submitForm: document.getElementById("submitForm"),
    submitCategory: document.getElementById("submitCategory"),
    submitGenre: document.getElementById("submitGenre"),
    submitCountry: document.getElementById("submitCountry"),
    adminFormGenreSelect: document.getElementById("adminFormGenreSelect"),
    adminFormCountrySelect: document.getElementById("adminFormCountrySelect"),
    suggestEditModal: document.getElementById("suggestEditModal"),
    suggestEditClose: document.getElementById("suggestEditClose"),
    suggestEditForm: document.getElementById("suggestEditForm"),
    suggestEditIntro: document.getElementById("suggestEditIntro"),
    suggestEditField: document.getElementById("suggestEditField"),
    suggestEditCurrent: document.getElementById("suggestEditCurrent"),
    suggestEditValue: document.getElementById("suggestEditValue"),
    suggestEditNote: document.getElementById("suggestEditNote"),
    suggestEditSubmitBtn: document.getElementById("suggestEditSubmitBtn"),
    suggestEditStatus: document.getElementById("suggestEditStatus"),
    adminGoSubmissionsBtn: document.getElementById("adminGoSubmissionsBtn"),
    adminSubmissionsBadge: document.getElementById("adminSubmissionsBadge"),
    adminSubmissionsView: document.getElementById("adminSubmissionsView"),
    adminSubmissionsBackBtn: document.getElementById("adminSubmissionsBackBtn"),
    adminSubmissionsApproveAllBtn: document.getElementById("adminSubmissionsApproveAllBtn"),
    adminSubmissionsStatus: document.getElementById("adminSubmissionsStatus"),
    adminSubmissionsList: document.getElementById("adminSubmissionsList"),
    adminGoSuggestionsBtn: document.getElementById("adminGoSuggestionsBtn"),
    adminSuggestionsBadge: document.getElementById("adminSuggestionsBadge"),
    adminSuggestionsView: document.getElementById("adminSuggestionsView"),
    adminSuggestionsBackBtn: document.getElementById("adminSuggestionsBackBtn"),
    adminSuggestionsStatus: document.getElementById("adminSuggestionsStatus"),
    adminSuggestionsList: document.getElementById("adminSuggestionsList"),
    adminGoVerificationsBtn: document.getElementById("adminGoVerificationsBtn"),
    adminVerificationsBadge: document.getElementById("adminVerificationsBadge"),
    adminVerificationsView: document.getElementById("adminVerificationsView"),
    adminVerificationsBackBtn: document.getElementById("adminVerificationsBackBtn"),
    adminVerificationsStatus: document.getElementById("adminVerificationsStatus"),
    adminVerificationsList: document.getElementById("adminVerificationsList"),
    sidebarProfilesBadge: document.getElementById("sidebarProfilesBadge"),
    adminGoBlogBtn: document.getElementById("adminGoBlogBtn"),
    blogEditorPage: document.getElementById("blogEditorPage"),
    blogEditorCloseBtn: document.getElementById("blogEditorCloseBtn"),
    adminBlogListView: document.getElementById("adminBlogListView"),
    adminBlogBackBtn: document.getElementById("adminBlogBackBtn"),
    adminBlogNewBtn: document.getElementById("adminBlogNewBtn"),
    adminBlogListStatus: document.getElementById("adminBlogListStatus"),
    adminBlogList: document.getElementById("adminBlogList"),
    adminBlogForm: document.getElementById("adminBlogForm"),
    adminBlogFormTitle: document.getElementById("adminBlogFormTitle"),
    adminBlogPostId: document.getElementById("adminBlogPostId"),
    adminBlogTitleInput: document.getElementById("adminBlogTitleInput"),
    adminBlogSlugInput: document.getElementById("adminBlogSlugInput"),
    adminBlogAuthorInput: document.getElementById("adminBlogAuthorInput"),
    adminBlogDateInput: document.getElementById("adminBlogDateInput"),
    adminBlogExcerptInput: document.getElementById("adminBlogExcerptInput"),
    adminBlogCoverInput: document.getElementById("adminBlogCoverInput"),
    adminBlogCoverPreview: document.getElementById("adminBlogCoverPreview"),
    adminBlogToolbar: document.getElementById("adminBlogToolbar"),
    adminBlogBodyInput: document.getElementById("adminBlogBodyInput"),
    adminBlogLinkBtn: document.getElementById("adminBlogLinkBtn"),
    adminBlogUnlinkBtn: document.getElementById("adminBlogUnlinkBtn"),
    adminBlogImageBtn: document.getElementById("adminBlogImageBtn"),
    adminBlogVideoBtn: document.getElementById("adminBlogVideoBtn"),
    adminBlogInlineImageInput: document.getElementById("adminBlogInlineImageInput"),
    blogVideoPickerModal: document.getElementById("blogVideoPickerModal"),
    blogVideoPickerClose: document.getElementById("blogVideoPickerClose"),
    adminBlogVideoSearch: document.getElementById("adminBlogVideoSearch"),
    adminBlogVideoResults: document.getElementById("adminBlogVideoResults"),
    adminBlogSaveDraftBtn: document.getElementById("adminBlogSaveDraftBtn"),
    adminBlogPublishBtn: document.getElementById("adminBlogPublishBtn"),
    adminBlogCancelBtn: document.getElementById("adminBlogCancelBtn"),
    adminBlogFormStatus: document.getElementById("adminBlogFormStatus"),
    adminGoChannelBtn: document.getElementById("adminGoChannelBtn"),
    adminChannelView: document.getElementById("adminChannelView"),
    adminChannelBackBtn: document.getElementById("adminChannelBackBtn"),
    adminGoVoteRoundsBtn: document.getElementById("adminGoVoteRoundsBtn"),
    adminVoteRoundsView: document.getElementById("adminVoteRoundsView"),
    adminVoteRoundsBackBtn: document.getElementById("adminVoteRoundsBackBtn"),
    adminVoteRoundsStatus: document.getElementById("adminVoteRoundsStatus"),
    adminVoteRoundHistory: document.getElementById("adminVoteRoundHistory"),
    adminResetAllVotesBtn: document.getElementById("adminResetAllVotesBtn"),
    adminRetirementTopN: document.getElementById("adminRetirementTopN"),
    adminRetirementDays: document.getElementById("adminRetirementDays"),
    adminRunRetirementCheckBtn: document.getElementById("adminRunRetirementCheckBtn"),
    adminRetirementStatus: document.getElementById("adminRetirementStatus"),
    adminHallOfFameList: document.getElementById("adminHallOfFameList"),
    adminGoGraphicsBtn: document.getElementById("adminGoGraphicsBtn"),
    adminGraphicsView: document.getElementById("adminGraphicsView"),
    adminGraphicsBackBtn: document.getElementById("adminGraphicsBackBtn"),
    adminGraphicTopVotedBtn: document.getElementById("adminGraphicTopVotedBtn"),
    adminGraphicLatestBtn: document.getElementById("adminGraphicLatestBtn"),
    adminGraphicMauisPicksBtn: document.getElementById("adminGraphicMauisPicksBtn"),
    adminGraphicsStatus: document.getElementById("adminGraphicsStatus"),
    adminGraphicsPreview: document.getElementById("adminGraphicsPreview"),
    adminGraphicsPreviewImg: document.getElementById("adminGraphicsPreviewImg"),
    adminGraphicsDownloadBtn: document.getElementById("adminGraphicsDownloadBtn"),
    adminGoUsernamesBtn: document.getElementById("adminGoUsernamesBtn"),
    adminFlaggedUsernamesBadge: document.getElementById("adminFlaggedUsernamesBadge"),
    adminUsernamesView: document.getElementById("adminUsernamesView"),
    adminUsernamesBackBtn: document.getElementById("adminUsernamesBackBtn"),
    adminUsernamesStatus: document.getElementById("adminUsernamesStatus"),
    adminFlaggedCount: document.getElementById("adminFlaggedCount"),
    adminFlaggedList: document.getElementById("adminFlaggedList"),
    adminReservedCount: document.getElementById("adminReservedCount"),
    adminReservedInput: document.getElementById("adminReservedInput"),
    adminReservedAddBtn: document.getElementById("adminReservedAddBtn"),
    adminReservedList: document.getElementById("adminReservedList"),
    topBarVoteBtn: document.getElementById("topBarVoteBtn"),
    voteModal: document.getElementById("voteModal"),
    voteClose: document.getElementById("voteClose"),
    voteModalHint: document.getElementById("voteModalHint"),
    voteStatus: document.getElementById("voteStatus"),
    voteSignInPrompt: document.getElementById("voteSignInPrompt"),
    voteSignInBtn: document.getElementById("voteSignInBtn"),
    voteSearchInput: document.getElementById("voteSearchInput"),
    voteSearchResults: document.getElementById("voteSearchResults"),
    voteLeaderboard: document.getElementById("voteLeaderboard"),
    adminChannelRestartBtn: document.getElementById("adminChannelRestartBtn"),
    adminChannelStatus: document.getElementById("adminChannelStatus"),
    adminChannelModeOrdered: document.getElementById("adminChannelModeOrdered"),
    adminChannelModeShuffled: document.getElementById("adminChannelModeShuffled"),
    adminChannelReshuffleBtn: document.getElementById("adminChannelReshuffleBtn"),
    adminChannelVideoSearch: document.getElementById("adminChannelVideoSearch"),
    adminChannelVideoResults: document.getElementById("adminChannelVideoResults"),
    adminChannelPlaylistSelect: document.getElementById("adminChannelPlaylistSelect"),
    adminChannelAddPlaylistBtn: document.getElementById("adminChannelAddPlaylistBtn"),
    adminChannelQueueCount: document.getElementById("adminChannelQueueCount"),
    adminChannelQueueDuration: document.getElementById("adminChannelQueueDuration"),
    adminChannelQueueList: document.getElementById("adminChannelQueueList"),
    adminChannelShuffleRow: document.getElementById("adminChannelShuffleRow"),
    adminChannelInsertUrl: document.getElementById("adminChannelInsertUrl"),
    adminChannelInsertTime: document.getElementById("adminChannelInsertTime"),
    adminChannelInsertBtn: document.getElementById("adminChannelInsertBtn"),
    adminChannelInsertStatus: document.getElementById("adminChannelInsertStatus"),
    adminChannelScheduledInsertRow: document.getElementById("adminChannelScheduledInsertRow"),
    adminChannelScheduledInsertText: document.getElementById("adminChannelScheduledInsertText"),
    adminChannelCancelInsertBtn: document.getElementById("adminChannelCancelInsertBtn"),
    adminChannelPreviewBox: document.getElementById("adminChannelPreviewBox"),
    adminChannelPreviewLabel: document.getElementById("adminChannelPreviewLabel"),
    submitFormBtn: document.getElementById("submitFormBtn"),
    submitVideoLinkHint: document.getElementById("submitVideoLinkHint"),
    submitFormStatus: document.getElementById("submitFormStatus"),
    submitThanksModal: document.getElementById("submitThanksModal"),
    submitThanksBack: document.getElementById("submitThanksBack"),
    submitThanksAgain: document.getElementById("submitThanksAgain"),
    profileThanksModal: document.getElementById("profileThanksModal"),
    profileThanksBack: document.getElementById("profileThanksBack"),
    msgBoardTab: document.getElementById("msgBoardTab"),
    msgBoardPanel: document.getElementById("msgBoardPanel"),
    msgBoardClose: document.getElementById("msgBoardClose"),
    msgBoardMessages: document.getElementById("msgBoardMessages"),
    msgBoardForm: document.getElementById("msgBoardForm"),
    msgBoardInput: document.getElementById("msgBoardInput"),
    msgBoardSigninNote: document.getElementById("msgBoardSigninNote"),
    msgBoardSignInBtn: document.getElementById("msgBoardSignInBtn"),
    msgBoardBlockedNote: document.getElementById("msgBoardBlockedNote"),
    headerMenuBtn: document.getElementById("headerMenuBtn"),
    headerLinks: document.getElementById("headerLinks"),
    headerMenuClose: document.getElementById("headerMenuClose"),
    bottomNavHome: document.getElementById("bottomNavHome"),
    bottomNavFavorites: document.getElementById("bottomNavFavorites"),
    bottomNavSearch: document.getElementById("bottomNavSearch"),
    bottomNavTV: document.getElementById("bottomNavTV"),
    bottomNavSettings: document.getElementById("bottomNavSettings"),
    openPodcastBtn: document.getElementById("openPodcastBtn"),
    podcastModal: document.getElementById("podcastModal"),
    podcastModalClose: document.getElementById("podcastModalClose"),
    dmModal: document.getElementById("dmModal"),
    dmModalClose: document.getElementById("dmModalClose"),
    dmModalTitle: document.getElementById("dmModalTitle"),
    dmMessages: document.getElementById("dmMessages"),
    dmStatus: document.getElementById("dmStatus"),
    dmComposerForm: document.getElementById("dmComposerForm"),
    dmComposerInput: document.getElementById("dmComposerInput"),
    dmSendBtn: document.getElementById("dmSendBtn"),
    openAdminBtn: document.getElementById("openAdminBtn"),
    adminModal: document.getElementById("adminModal"),
    adminClose: document.getElementById("adminClose"),
    adminLandingView: document.getElementById("adminLandingView"),
    adminGoAddBtn: document.getElementById("adminGoAddBtn"),
    adminGoBulkBtn: document.getElementById("adminGoBulkBtn"),
    adminGoPublishBtn: document.getElementById("adminGoPublishBtn"),
    adminViewersChoiceToggle: document.getElementById("adminViewersChoiceToggle"),
    adminFeaturedToggle: document.getElementById("adminFeaturedToggle"),
    adminUnplayableToggle: document.getElementById("adminUnplayableToggle"),
    adminHomepageTogglesStatus: document.getElementById("adminHomepageTogglesStatus"),
    adminLandingStatus: document.getElementById("adminLandingStatus"),
    adminForm: document.getElementById("adminForm"),
    adminFormTitle: document.getElementById("adminFormTitle"),
    adminFormCancelBtn: document.getElementById("adminFormCancelBtn"),
    adminFormDeleteBtn: document.getElementById("adminFormDeleteBtn"),
    adminFormSaveBtn: document.getElementById("adminFormSaveBtn"),
    adminYoutubeSearchBtn: document.getElementById("adminYoutubeSearchBtn"),
    adminFormStatus: document.getElementById("adminFormStatus"),
    adminBulkView: document.getElementById("adminBulkView"),
    adminBulkTextarea: document.getElementById("adminBulkTextarea"),
    adminBulkBackdoorCheckbox: document.getElementById("adminBulkBackdoorCheckbox"),
    adminBulkPreviewBtn: document.getElementById("adminBulkPreviewBtn"),
    adminBulkCancelBtn: document.getElementById("adminBulkCancelBtn"),
    adminBulkStatus: document.getElementById("adminBulkStatus"),
    adminBulkPreview: document.getElementById("adminBulkPreview"),
    adminBulkCommitRow: document.getElementById("adminBulkCommitRow"),
    adminBulkCommitBtn: document.getElementById("adminBulkCommitBtn"),
    openSettingsBtn: document.getElementById("openSettingsBtn"),
    settingsModal: document.getElementById("settingsModal"),
    settingsSyncNote: document.getElementById("settingsSyncNote"),
    clearRecentBtn: document.getElementById("clearRecentBtn"),
    favoritesSyncNote: document.getElementById("favoritesSyncNote"),
    clearFavoritesBtn: document.getElementById("clearFavoritesBtn"),
    shareFavoritesBtn: document.getElementById("shareFavoritesBtn"),
    voterNameRow: document.getElementById("voterNameRow"),
    voterNameToggle: document.getElementById("voterNameToggle"),
    voteCreditsRow: document.getElementById("voteCreditsRow"),
    voteCreditsBalance: document.getElementById("voteCreditsBalance"),
    walletBuyButtons: document.getElementById("walletBuyButtons"),
    usernameRow: document.getElementById("usernameRow"),
    usernameInput: document.getElementById("usernameInput"),
    usernameSaveBtn: document.getElementById("usernameSaveBtn"),
    usernameModal: document.getElementById("usernameModal"),
    usernameModalClose: document.getElementById("usernameModalClose"),
    usernameModalInput: document.getElementById("usernameModalInput"),
    usernameModalStatus: document.getElementById("usernameModalStatus"),
    usernameModalSaveBtn: document.getElementById("usernameModalSaveBtn"),
    usernameModalSkipBtn: document.getElementById("usernameModalSkipBtn"),
    autoplayToggle: document.getElementById("autoplayToggle"),
    themeToggle: document.getElementById("themeToggle"),
    adminNormieRow: document.getElementById("adminNormieRow"),
    adminNormieToggle: document.getElementById("adminNormieToggle"),
    settingsStatus: document.getElementById("settingsStatus")
  };

  // "land" mirrors the existing "cloud" easter-egg link -- same rainbow
  // letter-hop style (shares .cloud-link), opposite side. Points at
  // land.html, a standalone stylized title card meant to be screenshotted
  // as a 16:9 thumbnail image, not a real navigation entry point.
  els.appFooter.innerHTML =
    '<a href="land.html" class="cloud-link land-link" aria-label="Land"><span>l</span><span>a</span><span>n</span><span>d</span></a>' +
    '<span class="app-footer-text">v' + APP_VERSION + " · Created by MnC · 2026</span>" +
    '<a href="cloud.html" class="cloud-link" aria-label="Word Cloud"><span>c</span><span>l</span><span>o</span><span>u</span><span>d</span></a>';

  var LATEST_STRIP_COUNT = 50;
  var LATEST_TOP_RANDOM_COUNT = 3; // strictly the newest -- randomized among themselves so a reload doesn't always show the same order
  var LATEST_TOP_POOL_SIZE = 20; // window the top-3 draw from
  // Entries below this rowNum are internal research/backfill, not real
  // user submissions -- Latest Submissions should only ever draw from
  // rowNum >= this floor. rowNum 13179 (Jill Blutt -- "Untitled") is the
  // earliest confirmed real submission. row.backdoor (admin bulk-import
  // checkbox, see BULK_FIELD_ALIASES/buildBulkDoc) is the general
  // per-entry escape valve for anything *above* the floor that still isn't
  // a real submission -- e.g. a future bulk research/backfill import,
  // which is exactly what the old hardcoded LATEST_EXCLUDED_RANGES rowNum
  // list (the 50-entry Michel Gondry block, now entirely below the floor
  // anyway) was a one-off version of.
  var LATEST_MIN_ROWNUM = 13179;

  function isEligibleLatestSubmission(row) {
    var n = parseInt(row.rowNum, 10);
    if (isNaN(n) || n < LATEST_MIN_ROWNUM) return false;
    if (row.backdoor) return false;
    if (state.hideUnplayableEntries && !hasVideo(row)) return false;
    return true;
  }
  var SPOTLIGHT_COUNT = 5; // desktop shows all 5; mobile caps the visible count via CSS (see .spotlight-card:nth-child)

  var YEAR_NONE = "__no-year__";
  var GENRE_NONE = "__no-genre__";
  var COUNTRY_NONE = "__no-country__";

  // TV Mode swaps the shared Year/Genre filters for coarser, browsing-
  // friendlier buckets (see enterTVFilterMode/exitTVFilterMode) -- exact
  // year/genre picking makes sense when you're hunting for something
  // specific on Search, but is too fussy for "surprise me" channel surfing.
  // Year has three granularities, switched via the dial's lever (see
  // tvYearBucketForRow/state.tvYearGranularity): Eras (this list -- 2000s/
  // 90s/80s/70s each split into three, "Years" for the dial-lever value,
  // not to be confused with TV_YEAR_* below), Decades (coarser, no splits),
  // and Years (exact, computed from the data -- see activeYearBuckets()).
  var TV_ERA_BUCKETS = [
    { key: "2020s", label: "2020s", shortLabel: "20s", min: 2020, max: 2029 },
    { key: "2010s", label: "2010s", shortLabel: "10s", min: 2010, max: 2019 },
    { key: "2000s-late", label: "Late-2000s", shortLabel: "L00s", min: 2007, max: 2009 },
    { key: "2000s-mid", label: "Mid-2000s", shortLabel: "M00s", min: 2004, max: 2006 },
    { key: "2000s-early", label: "Early-2000s", shortLabel: "E00s", min: 2000, max: 2003 },
    { key: "1990s-late", label: "Late-90s", shortLabel: "L90s", min: 1997, max: 1999 },
    { key: "1990s-mid", label: "Mid-90s", shortLabel: "M90s", min: 1994, max: 1996 },
    { key: "1990s-early", label: "Early-90s", shortLabel: "E90s", min: 1990, max: 1993 },
    { key: "1980s-late", label: "Late-80s", shortLabel: "L80s", min: 1987, max: 1989 },
    { key: "1980s-mid", label: "Mid-80s", shortLabel: "M80s", min: 1984, max: 1986 },
    { key: "1980s-early", label: "Early-80s", shortLabel: "E80s", min: 1980, max: 1983 },
    { key: "1970s-late", label: "Late-70s", shortLabel: "L70s", min: 1977, max: 1979 },
    { key: "1970s-mid", label: "Mid-70s", shortLabel: "M70s", min: 1974, max: 1976 },
    { key: "1970s-early", label: "Early-70s", shortLabel: "E70s", min: 1970, max: 1973 },
    { key: "pre-mv", label: "Pre-Music Video", shortLabel: "Pre-MV", min: -Infinity, max: 1969 }
  ];

  // Coarser than TV_ERA_BUCKETS -- no Early/Mid/Late split, just the plain
  // decade.
  var TV_DECADE_BUCKETS = [
    { key: "d-2020s", label: "2020s", shortLabel: "20s", min: 2020, max: 2029 },
    { key: "d-2010s", label: "2010s", shortLabel: "10s", min: 2010, max: 2019 },
    { key: "d-2000s", label: "2000s", shortLabel: "00s", min: 2000, max: 2009 },
    { key: "d-1990s", label: "90s", shortLabel: "90s", min: 1990, max: 1999 },
    { key: "d-1980s", label: "80s", shortLabel: "80s", min: 1980, max: 1989 },
    { key: "d-1970s", label: "70s", shortLabel: "70s", min: 1970, max: 1979 },
    { key: "d-pre-mv", label: "Pre-Music Video", shortLabel: "Pre", min: -Infinity, max: 1969 }
  ];

  // 10 broad groups covering the catalog's ~190 distinct genre tags. Exact
  // tags not listed here (new/rare ones) fall back to "other" rather than
  // breaking the grouping.
  var TV_GENRE_GROUPS = [
    { key: "pop", label: "Pop" },
    { key: "rock", label: "Rock" },
    { key: "metal-punk", label: "Metal & Punk" },
    { key: "hiphop", label: "Hip-Hop/Rap" },
    { key: "rnb", label: "R&B/Soul/Funk" },
    { key: "electronic", label: "Electronic/Dance" },
    { key: "country", label: "Country/Folk" },
    { key: "world", label: "Latin/World/Reggae" },
    { key: "jazz", label: "Jazz/Blues/Classical" },
    { key: "other", label: "Other" }
  ];

  var TV_GENRE_MAP = {
    "Pop": "pop", "Pop Rock": "pop", "Pop/Rock": "pop", "Teen Pop": "pop", "Euro Pop": "pop",
    "French Pop": "pop", "K-Pop": "pop", "J-Pop": "pop", "Indie Pop": "pop", "P-Pop": "pop",
    "Mandopop": "pop", "Punjabi Pop": "pop", "Indian Pop": "pop", "Korean Pop": "pop",
    "Vocal Pop": "pop", "Traditional Vocal Pop": "pop", "Britpop": "pop", "Christmas: Pop": "pop",
    "Arabic Pop": "pop",

    "Rock": "rock", "Alternative": "rock", "Alternative Rock": "rock", "Indie Rock": "rock",
    "Classic Rock": "rock", "Hard Rock": "rock", "New Wave & Post-Punk": "rock", "New Wave": "rock",
    "Southern Rock": "rock", "Arena Rock": "rock", "Prog-Rock/Art Rock": "rock", "Progressive": "rock",
    "Psychedelic Rock": "rock", "Psychedelic": "rock", "Folk-Rock": "rock", "Soft Rock": "rock",
    "Goth Rock": "rock", "Goth & Industrial": "rock", "Japanese Rock": "rock", "Chinese Rock": "rock",
    "American Alternative": "rock", "British Alternative": "rock", "Album-Oriented Rock (AOR)": "rock",
    "Indie & Lo-Fi": "rock", "Rock & Roll": "rock",

    "Metal": "metal-punk", "Heavy Metal": "metal-punk", "Hard Rock & Metal": "metal-punk",
    "Thrash & Speed Metal": "metal-punk", "Death Metal": "metal-punk", "Death Metal/Black Metal": "metal-punk",
    "Pop Metal": "metal-punk", "Hair Metal": "metal-punk", "Punk": "metal-punk",
    "Hardcore & Punk": "metal-punk", "Pop Punk": "metal-punk", "Industrial": "metal-punk",

    "Rap/Hip Hop": "hiphop", "Gangsta & Hardcore": "hiphop", "Gangsta Rap": "hiphop",
    "Old School Rap": "hiphop", "West Coast Rap": "hiphop", "East Coast Rap": "hiphop",
    "Southern Rap": "hiphop", "Pop Rap": "hiphop", "Alternative Rap": "hiphop",
    "Experimental Rap": "hiphop", "Hardcore Rap": "hiphop", "Dirty South": "hiphop",
    "Freestyle": "hiphop", "East Coast": "hiphop", "West Coast": "hiphop",

    "R&B/Soul": "rnb", "R&B": "rnb", "Contemporary R&B": "rnb", "Neo-Soul": "rnb",
    "Soul": "rnb", "Classic R&B": "rnb", "Funk": "rnb",

    "Electronic": "electronic", "Dance": "electronic", "Dance & Electronic": "electronic",
    "Electronica": "electronic", "House": "electronic", "Techno": "electronic", "Trance": "electronic",
    "Dubstep": "electronic", "Drum & Bass": "electronic", "Breakbeat": "electronic",
    "Downtempo": "electronic", "IDM/Experimental": "electronic", "Big Beat": "electronic",
    "Ambient": "electronic", "Jungle/Drum'n'bass": "electronic", "Afro House": "electronic",
    "World Dance": "electronic", "Alternative Dance": "electronic", "Bass": "electronic",

    "Country": "country", "Contemporary Country": "country", "Traditional Country": "country",
    "Alt-Country & Americana": "country", "Country & Bluegrass": "country", "Bluegrass": "country",
    "Americana": "country", "Honky-Tonk": "country", "Folk": "country", "Contemporary Folk": "country",
    "Alternative Folk": "country", "Traditional Folk": "country", "Singer/Songwriter": "country",
    "Singer Songwriter": "country", "Contemporary Singer/Songwriter": "country", "Roots Rock": "country",
    "Country Gospel": "country",

    "Latin Music": "world", "Raices": "world", "International": "world", "World": "world",
    "Worldwide": "world", "Caribbean & Cuba": "world", "Reggae": "world", "Dancehall": "world",
    "Modern Dancehall": "world", "Afrobeats": "world", "Afro-Beat": "world", "Africa": "world",
    "North African": "world", "Middle East": "world", "Far East & Asia": "world", "Bollywood": "world",
    "Regional Indian": "world", "Tamil": "world", "Europe": "world", "Ska": "world",

    "Jazz": "jazz", "Vocal Jazz": "jazz", "Bebop": "jazz", "Avant Garde & Free Jazz": "jazz",
    "Traditional Jazz & Ragtime": "jazz", "Jazz Fusion": "jazz", "Classical": "jazz",
    "Classical Crossover": "jazz", "Blues": "jazz", "Chicago Blues": "jazz", "Delta Blues": "jazz",
    "Acoustic Blues": "jazz", "Electric Blues Guitar": "jazz", "Modern Blues": "jazz",
    "Contemporary Blues": "jazz", "Standards": "jazz", "Big Band": "jazz", "Easy Listening": "jazz",
    "Lounge": "jazz", "New Age": "jazz",

    "Soundtrack": "other", "Soundtracks": "other", "Original Score": "other", "Musicals": "other",
    "Broadway & Vocalists": "other", "Christian": "other", "Christian & Gospel": "other",
    "Christian Contemporary Music": "other", "CCM": "other", "Gospel": "other", "Holiday": "other",
    "Christmas": "other", "Christmas: R&B": "other", "Children's Music": "other", "Lullabies": "other",
    "Sing-A-Longs": "other", "Comedy": "other", "Standup Comedy": "other",
    "Poetry, Spoken Word & Interviews": "other", "Spoken Word": "other", "Karaoke": "other",
    "Educational": "other", "Environmental": "other", "Meditation": "other",
    "Fitness & Workout": "other", "Vocal": "other", "Instrumental": "other", "Miscellaneous": "other",
    "Oldies & Retro": "other", "Oldies": "other", "Old School": "other", "Tribute": "other",
    "Styles": "other", "Music": "other"
  };

  // Returns null (not the Pre-Music Video bucket) for a blank/unparseable
  // year -- "Pre-Music Video" means "older than the format existed," not
  // "we don't know when this was released." Undated rows just don't
  // belong to any year bucket and stay unreachable via the year dial,
  // same as they already are via the Genre tiles' "no genre" case.
  function tvEraBucketFor(yearValue) {
    var y = parseInt(yearValue, 10);
    if (isNaN(y)) return null;
    for (var i = 0; i < TV_ERA_BUCKETS.length; i++) {
      var b = TV_ERA_BUCKETS[i];
      if (y >= b.min && y <= b.max) return b.key;
    }
    return "pre-mv";
  }

  function tvDecadeBucketFor(yearValue) {
    var y = parseInt(yearValue, 10);
    if (isNaN(y)) return null;
    for (var i = 0; i < TV_DECADE_BUCKETS.length; i++) {
      var b = TV_DECADE_BUCKETS[i];
      if (y >= b.min && y <= b.max) return b.key;
    }
    return "d-pre-mv";
  }

  // Dispatches on state.tvYearGranularity (set by the dial's lever -- see
  // #tvYearLever) so matchesYear() and renderTVYearDial() share one
  // definition of "which bucket does this row fall into." "years" mode has
  // no fixed bucket list -- the bucket key IS the row's own year string, so
  // it just needs an exact match (see activeYearBuckets() for how those
  // options get built).
  function tvYearBucketForRow(row) {
    if (state.tvYearGranularity === "decades") return tvDecadeBucketFor(row.year);
    if (state.tvYearGranularity === "years") return row.year ? String(row.year) : null;
    return tvEraBucketFor(row.year);
  }

  // Builds the option list for whichever granularity is active. Eras/
  // Decades are fixed lists (newest first); Years is computed from the data
  // -- one bucket per distinct year actually present, also newest first to
  // match, no shortLabel since there can be 80+ of them and a per-tick
  // label would be unreadable (see the fine-tick styling in
  // renderTVYearDial()).
  function activeYearBuckets(rows) {
    if (state.tvYearGranularity === "decades") return TV_DECADE_BUCKETS;
    if (state.tvYearGranularity === "years") {
      var years = {};
      rows.forEach(function (r) { if (r.year) years[r.year] = true; });
      return Object.keys(years).sort(function (a, b) { return parseInt(b, 10) - parseInt(a, 10); })
        .map(function (y) { return { key: y, label: y, shortLabel: "" }; });
    }
    return TV_ERA_BUCKETS;
  }

  function tvGenreGroupsForRow(row) {
    var genres = row.genres || [];
    if (!genres.length) return ["other"];
    var groups = {};
    genres.forEach(function (g) { groups[TV_GENRE_MAP[g] || "other"] = true; });
    return Object.keys(groups);
  }

  // In-house description first; YouTube's own uploader description/tags
  // (backfilled via scripts/backfill-youtube-metadata.js) as fallback.
  // Vimeo has no equivalent data source yet -- a Vimeo-only entry with no
  // in-house description just shows no description, not a bug, there's
  // nothing to fall back to until that gap is backfilled separately.
  function resultDescription(row) {
    return row.description || row.youtubeSearchText || "";
  }

  // Thumb-left/description-right list card -- the Search results view's
  // card template (see render()/renderGroupSection() below). Used to be
  // Advanced Search's own card before that page was sunset in favor of
  // just using this look for Search directly.
  function resultCardHtml(row) {
    var thumbAlt = escapeHtml((row.song || "Untitled") + (row.artist ? " — " + row.artist : ""));
    var thumb = videoThumbImgHtml(row, thumbAlt);
    var artistLine = row.artist || "";
    if (row.director) artistLine += (artistLine ? " · " : "") + "Dir. " + row.director;
    var desc = resultDescription(row);
    return '<div class="result-card" data-row="' + escapeHtml(row.rowNum) + '">' +
      '<div class="result-card-thumb">' + thumb + "</div>" +
      '<div class="result-card-info">' +
        '<div class="result-card-song">' + escapeHtml(row.song || "(untitled)") + "</div>" +
        '<div class="result-card-artist">' + escapeHtml(artistLine) + "</div>" +
        (desc ? '<p class="result-card-desc">' + escapeHtml(desc) + "</p>" : "") +
      "</div>" +
    "</div>";
  }

  // Standard cross-browser modal scroll lock: freezing the body at scroll
  // position 0 via `position: fixed; top: -Ypx` while a modal is open (and
  // restoring both on close) prevents the background page from scrolling
  // underneath it, which plain `overflow: hidden` doesn't reliably do on
  // mobile Safari.
  var scrollLockCount = 0;
  var scrollLockY = 0;
  function lockBodyScroll() {
    if (scrollLockCount === 0) {
      scrollLockY = window.scrollY || window.pageYOffset || 0;
      document.body.style.position = "fixed";
      document.body.style.top = "-" + scrollLockY + "px";
      document.body.style.left = "0";
      document.body.style.right = "0";
    }
    scrollLockCount++;
  }

  function unlockBodyScroll() {
    scrollLockCount = Math.max(0, scrollLockCount - 1);
    if (scrollLockCount === 0) {
      document.body.style.position = "";
      document.body.style.top = "";
      document.body.style.left = "";
      document.body.style.right = "";
      window.scrollTo(0, scrollLockY);
    }
  }

  // Popups (lightbox, submit/settings/recent modals, the mobile header menu)
  // don't otherwise touch browser history, so the Android/browser back
  // button skips right past them and exits the app/tab instead of just
  // closing whatever's open. Pushing one history entry per "layer" makes
  // back behave like a dismiss instead of a full exit: popstate closes
  // whatever's open rather than navigating away. Only one entry is ever
  // pushed at a time (modalHistoryActive) since only one popup is open at
  // once -- switching between popups (e.g. Recently Viewed -> lightbox)
  // reuses the same layer rather than stacking a new history entry per hop.
  var modalHistoryActive = false;

  function pushModalHistory() {
    if (modalHistoryActive) return;
    // Strip any hash from the entry we're about to anchor "closed" state
    // to. If the page was loaded (or refreshed) directly on a deep-link
    // hash -- a lightbox's #song-slug-N, #profile-, #tv, etc. -- that hash
    // is otherwise baked into this base entry forever: opening one modal,
    // switching straight to a second one without closing the first (which
    // reuses this same layer, see the comment above), then closing that
    // second one lands back on this base entry via history.back() --
    // showing the FIRST modal's stale hash in the address bar and, since
    // hashchange fires on the way back, silently reopening that stale
    // deep link instead of just closing. Stripping it here means the
    // entry every modal ultimately closes back down to is always a clean
    // browsing state, cold-load hash or not.
    history.replaceState(history.state, "", location.pathname + location.search);
    modalHistoryActive = true;
    history.pushState({ mvgModal: true }, "", location.href);
  }

  function closeAllModalsHard() {
    closeLightbox();
    closePlaylistPlayer();
    closeBulkEditModal();
    closeMemberEmailModal();
    closeDmThread();
    closeTVModal();
    closeSubmitModal();
    closeSubmitThanksModal();
    closeProfileThanksModal();
    closeSettingsModal();
    closeUsernamePromptModal();
    closeVoteModal();
    closeRecentModal();
    closePodcastModal();
    closeAdminModal();
    closeSuggestEditModal();
    closeBlogVideoPickerModal();
    closeBlogEditorPage();
    closeHeaderMenu();
  }

  // Call this from user-facing dismiss actions (X buttons, backdrop clicks,
  // Escape, clicking outside). Internal transitions between popups (e.g. a
  // Recently Viewed item opening the lightbox) should keep calling the
  // specific close*() function directly instead, so they don't trigger an
  // actual back-navigation.
  function dismissTopModal() {
    if (modalHistoryActive) {
      history.back();
    } else {
      closeAllModalsHard();
    }
  }

  window.addEventListener("popstate", function () {
    if (!modalHistoryActive) return;
    modalHistoryActive = false;
    closeAllModalsHard();
  });

  function scrollBelowStickyHeader(el) {
    var headerHeight = els.controls ? els.controls.getBoundingClientRect().height : 0;
    var y = el.getBoundingClientRect().top + window.scrollY - headerHeight - 10;
    window.scrollTo({ top: Math.max(y, 0), behavior: "auto" });
  }

  function moveVideoPairHome() {
    // TV Mode now lives permanently inside #tvModal (a lightbox), not the
    // main content flow, so it's no longer part of this defensive
    // re-anchoring -- only Favorites still needs it. The ad banner has its
    // own fixed spot further up (right after Maui's Picks, before Latest
    // Submissions). Featured stays anchored after News (see the homepage
    // section order comment in index.html -- Latest -> News -> Featured ->
    // Discover; this used to read "after the jump nav" back when Featured
    // sat right after it, before that reorder).
    els.latestStrip.after(els.favoritesStrip);
    els.blogLatestSidebar.after(els.featuredStrip);
  }

  function findRowByNum(rowNum) {
    return state.rows.filter(function (r) { return r.rowNum === rowNum; })[0] || null;
  }

  // Deep-link hash for a video's lightbox -- readably the song title (via
  // slugify(), see its own comment for why -- shared with the blog editor)
  // with rowNum as a trailing, unambiguous suffix. The slug is purely
  // cosmetic: applyDeepLinkFromHash() below only ever reads the trailing
  // digits back out, so a stale/renamed slug in an already-shared link
  // still resolves correctly -- rowNum is the only part that has to match.
  function lightboxHash(row) {
    return "#" + slugify(row.song || "untitled") + "-" + row.rowNum;
  }

  // Same idea as lightboxHash() but for a profile -- #profile-<slug>-<uid>.
  function profileHash(profile) {
    return "#profile-" + slugify(profile.displayName || "member") + "-" + profile.uid;
  }

  // Builds a "Copy link" button reused by every shareable modal (video
  // lightbox, profile lightbox, TV Mode) -- data-sharehash carries the
  // exact hash handleShareButtonClick() below turns into a full URL, so
  // one button markup + one click handler covers all of them instead of
  // each caller needing its own copy of the clipboard/share-sheet logic.
  function shareButtonHtml(hash, title) {
    return '<button type="button" class="lightbox-share-btn" data-sharehash="' + escapeHtml(hash) + '" data-sharetitle="' + escapeHtml(title) + '" title="Copy link" aria-label="Copy link">' + ICON_LINK + "</button>";
  }

  function handleShareButtonClick(shareBtn) {
    var shareLink = location.origin + location.pathname + shareBtn.getAttribute("data-sharehash");
    var shareTitle = shareBtn.getAttribute("data-sharetitle") || "MVG Library";
    var flash = function (copied) {
      if (!copied) { try { window.prompt("Copy this link:", shareLink); } catch (e) {} return; }
      var original = shareBtn.innerHTML;
      shareBtn.innerHTML = "✓";
      shareBtn.classList.add("is-active");
      setTimeout(function () { shareBtn.innerHTML = original; shareBtn.classList.remove("is-active"); }, 1500);
    };
    // navigator.share is mobile browsers' native share sheet (Messages,
    // WhatsApp, etc.) -- prefer it over clipboard-copy wherever it exists,
    // which today is effectively "on a phone" (desktop Chrome/Firefox
    // still don't implement it). Falls through to the clipboard/prompt
    // path on any failure, including the user just cancelling the sheet
    // (AbortError) -- no flash for that case, dismissing isn't a failure.
    if (navigator.share) {
      navigator.share({ title: shareTitle, url: shareLink }).catch(function (err) {
        if (err && err.name === "AbortError") return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(shareLink).then(function () { flash(true); }).catch(function () { flash(false); });
        } else {
          flash(false);
        }
      });
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(shareLink).then(function () { flash(true); }).catch(function () { flash(false); });
    } else {
      flash(false);
    }
  }

  // Must be declared before `state` below -- state.view calls this at
  // initialization time, and `var`-hoisted-but-unassigned constants (like
  // a LAST_TAB_KEY declared further down the file) would still be
  // `undefined` at that point, silently breaking the restore.
  var LAST_TAB_KEY = "mvg-last-tab";
  var VALID_TABS = { director: true, artist: true, song: true };

  function loadLastTabPref() {
    try {
      var saved = localStorage.getItem(LAST_TAB_KEY);
      return VALID_TABS[saved] ? saved : "director";
    } catch (e) {
      return "director";
    }
  }

  var CACHE_KEY = "mvg-wiki-cache-v5"; // bumped: v4 rows predate the release-date artifact fix
  var LIGHTBOX_SIZE_KEY = "mvg-lightbox-size";
  var LIGHTBOX_CROP_KEY = "mvg-lightbox-crop";
  var TV_CROP_KEY = "mvg-tv-crop";
  var TV_SIZE_KEY = "mvg-tv-size";
  // Whether this browser has EVER unmuted TV Mode before -- see the
  // isMuted comment on `state.tv` below for why a truly fresh instance
  // still has to start muted regardless of this (an unmuted first
  // playVideo() call happens outside any user gesture and risks the
  // browser silently blocking it). Once set, never cleared by muting
  // again later -- that's just "I want this one video quiet," not "go
  // back to defaulting silent forever."
  var TV_UNMUTED_KEY = "mvg-tv-unmuted";

  var state = {
    rows: [],
    view: loadLastTabPref(),
    query: "",
    category: "",
    year: "",
    genre: "",
    country: "",
    mvgOnly: false,
    activeLetter: null,
    lightboxRowNum: null,
    lightboxProfileUid: null,
    lightboxPlayer: null,
    lightboxSize: loadLightboxSizePref(),
    lightboxCrop: loadLightboxCropPref(),
    // Never persisted across page loads (see applyNavMode()'s comment) --
    // always starts on "watch", matching the page's own default view
    // (Home), so the switch and what's actually on screen never disagree.
    navMode: "watch",
    recentSet: {},
    // active: a track pool has been picked (armed or actually playing).
    // started: the viewer has pressed play -- a real YT player exists.
    // Armed-but-not-started is the "channel ready" static screen.
    // isMuted starts true for a browser that's never unmuted TV Mode
    // before: the very first playVideo()/autoplay call always happens
    // inside YouTube/Vimeo's own async onReady, not inside the click that
    // armed TV Mode, so it can't carry a user-gesture flag -- browsers
    // silently block unmuted autoplay/play() without one. Starting muted
    // keeps that first play() call within policy; unmuting via the Mute
    // button afterward is a real click and is allowed, same as it always
    // was clicking YouTube's own play icon before controls:false.
    // Once this browser has done that real-click unmute at least once
    // (loadTVUnmutedPref()/saveTVUnmutedPref(), set from setTVMuted()),
    // every later TV Mode instance defaults to unmuted straight away --
    // no reason to keep making a returning visitor re-click Mute every
    // single time just to satisfy a policy check their very first click
    // already satisfied for good.
    tv: { active: false, started: false, queue: [], index: 0, player: null, shellBuilt: false, crop: loadTVCropPref(), size: loadTVSizePref(), isPlaying: true, isMuted: !loadTVUnmutedPref(), volume: 100, ccEnabled: false, fullscreenAspect: "16:9" },
    // Whether the shared Year/Genre filters are currently showing TV Mode's
    // coarse buckets instead of the exact Search values -- see
    // enterTVFilterMode/exitTVFilterMode. homeYear/GenreBeforeTV hold the
    // Search-page selection while TV Mode has it swapped out, so closing the
    // modal restores exactly what was selected before.
    tvFilterMode: false,
    homeYearBeforeTV: "",
    homeGenreBeforeTV: "",
    homeMvgOnlyBeforeTV: false,
    tvActiveTab: "era",
    tvYearGranularity: "eras",
    // Set when a playlist is picked on TV Mode's Custom tab -- while set,
    // armTV()/refreshTVPoolIfActive() draw from this instead of
    // matchesFilters(), same as "Play All"'s customPool. Cleared by
    // picking a Genre/Era value or closing TV Mode.
    tvCustomPool: null,
    tvCustomPlaylistId: null,
    // Channel Mode -- the shared, synchronized queue (TV Mode's 4th tab).
    // doc mirrors the `channel/current` Firestore doc verbatim once loaded;
    // everything else here is local playback/session bookkeeping, not
    // synced state itself (every client derives its own position from
    // doc.anchorAt + doc.items, see computeChannelPosition()).
    channel: {
      doc: null,           // { items:[{rowNum|provider+videoId, duration, addedAt}], mode, shuffleSeed, anchorAt, scheduledInsert }, null until first loaded
      unsub: null,         // live listener while Channel tab is active
      resyncTimer: null,
      tuned: false,        // true once actively playing in Channel mode
      currentKind: null,   // "queue" | "insert" -- what's currently loaded
      currentOrder: null,  // the (possibly shuffled) item array the currently-loaded track came from ("queue" kind)
      currentIndex: -1,
      currentInsertVideoId: null, // set when currentKind is "insert"
      currentTrackStartedAt: null, // wall-clock ms this specific airing began -- for "X into this airing" comment timestamps
      commentsUnsub: null
    },
    // Playlist player (see openPlaylistPlayer()) -- rows is the ordered,
    // hasVideo()-filtered rowNums (never mutated after open; shuffle
    // reorders `order` instead so it can be un-shuffled back to this).
    playlistPlayer: {
      playlist: null,
      rows: [],
      order: [],
      index: 0,
      shuffle: false,
      large: false,
      player: null
    },
    // Bulk-select checkboxes on Search result cards (see
    // thumbSelectCheckboxHtml()/updateSearchSelectionBar()). A Set of
    // rowNums, not reset on filter/search changes -- refining a search
    // while curating a set shouldn't silently drop earlier picks just
    // because they scrolled out of view.
    searchSelection: new Set(),
    isAdmin: false,
    viewAsNormie: loadAdminNormiePref(), // per-device pref, see adminUiActive()
    // Site-wide (not per-device) homepage section toggles -- see
    // siteConfig/homepage below, listened to live via onSnapshot so an
    // admin flipping one updates every already-open tab, not just a
    // future page load.
    hideViewersChoice: false,
    hideFeatured: false,
    hideUnplayableEntries: true, // default on until siteConfig loads -- see startSiteConfigListener()
    adminRows: [],
    adminBulkParsed: [],
    // { feature, spotlight } of the row currently loaded into the admin
    // edit form, or null when adding new -- captured at load time so the
    // save handler's cap-eviction "did this flag just flip?" check doesn't
    // depend on state.adminRows being populated (it isn't, when editing a
    // single row straight from the lightbox -- see openAdminEditForRow()).
    adminFormOriginal: null,
    // Where the form/bulk-import subview was entered from -- "list" (full
    // Manage Entries was already loaded), "landing" (skipped loading the
    // list -- Add/Bulk Import shortcuts), or "lightbox" (single-doc edit
    // from the lightbox's admin button). Controls where Cancel/Back and a
    // successful save return to, and whether saving needs to patch/show a
    // list that may never have been loaded.
    adminReturnView: "landing"
  };

  var CATEGORY_CLASS = {
    "Music Video": "tag-music-video",
    "Dance": "tag-dance-sequence",
    "Montage": "tag-musical-montage",
    "DVD": "tag-dvd",
    "Live": "tag-live",
    "Installation": "tag-installation",
    "Short": "tag-short",
    "Docu": "tag-docu"
  };

  // The sheet's Country column may hold an ISO code (from the automated lookup
  // pass) or a full name (from new form submissions) — normalize either to a
  // clean full name at display time rather than enforcing one format upstream.
  var COUNTRY_CODE_TO_NAME = {
    AF: "Afghanistan", AL: "Albania", DZ: "Algeria", AD: "Andorra", AO: "Angola",
    AG: "Antigua and Barbuda", AR: "Argentina", AM: "Armenia", AU: "Australia", AT: "Austria",
    AZ: "Azerbaijan", BS: "Bahamas", BH: "Bahrain", BD: "Bangladesh", BB: "Barbados",
    BY: "Belarus", BE: "Belgium", BZ: "Belize", BJ: "Benin", BT: "Bhutan",
    BO: "Bolivia", BA: "Bosnia and Herzegovina", BW: "Botswana", BR: "Brazil", BN: "Brunei",
    BG: "Bulgaria", BF: "Burkina Faso", BI: "Burundi", CV: "Cabo Verde", KH: "Cambodia",
    CM: "Cameroon", CA: "Canada", CF: "Central African Republic", TD: "Chad", CL: "Chile",
    CN: "China", CO: "Colombia", KM: "Comoros", CG: "Congo-Brazzaville", CD: "Congo-Kinshasa",
    CR: "Costa Rica", CI: "Côte d'Ivoire", HR: "Croatia", CU: "Cuba", CY: "Cyprus", CZ: "Czechia",
    DK: "Denmark", DJ: "Djibouti", DM: "Dominica", DO: "Dominican Republic", EC: "Ecuador",
    EG: "Egypt", SV: "El Salvador", GQ: "Equatorial Guinea", ER: "Eritrea", EE: "Estonia",
    SZ: "Eswatini", ET: "Ethiopia", FJ: "Fiji", FI: "Finland", FO: "Faroe Islands", FR: "France",
    GA: "Gabon", GM: "Gambia", GE: "Georgia", DE: "Germany", GH: "Ghana",
    GR: "Greece", GD: "Grenada", GT: "Guatemala", GN: "Guinea", GW: "Guinea-Bissau",
    GY: "Guyana", HT: "Haiti", HK: "Hong Kong", HN: "Honduras", HU: "Hungary", IS: "Iceland",
    IN: "India", ID: "Indonesia", IR: "Iran", IQ: "Iraq", IE: "Ireland",
    IL: "Israel", IT: "Italy", JM: "Jamaica", JP: "Japan", JO: "Jordan",
    KZ: "Kazakhstan", KE: "Kenya", KI: "Kiribati", XK: "Kosovo", KW: "Kuwait",
    KG: "Kyrgyzstan", LA: "Laos", LV: "Latvia", LB: "Lebanon", LS: "Lesotho",
    LR: "Liberia", LY: "Libya", LI: "Liechtenstein", LT: "Lithuania", LU: "Luxembourg",
    MG: "Madagascar", MW: "Malawi", MY: "Malaysia", MV: "Maldives", ML: "Mali", MQ: "Martinique",
    MT: "Malta", MH: "Marshall Islands", MR: "Mauritania", MU: "Mauritius", MX: "Mexico",
    FM: "Micronesia", MD: "Moldova", MC: "Monaco", MN: "Mongolia", ME: "Montenegro",
    MA: "Morocco", MZ: "Mozambique", MM: "Myanmar", NA: "Namibia", NR: "Nauru",
    NP: "Nepal", NL: "Netherlands", NZ: "New Zealand", NI: "Nicaragua", NE: "Niger",
    NG: "Nigeria", KP: "North Korea", MK: "North Macedonia", NO: "Norway", OM: "Oman",
    PK: "Pakistan", PW: "Palau", PS: "Palestine", PA: "Panama", PG: "Papua New Guinea",
    PY: "Paraguay", PE: "Peru", PH: "Philippines", PL: "Poland", PT: "Portugal",
    PR: "Puerto Rico", QA: "Qatar", RO: "Romania", RU: "Russia", RW: "Rwanda",
    KN: "Saint Kitts and Nevis", LC: "Saint Lucia", VC: "Saint Vincent and the Grenadines", WS: "Samoa", SM: "San Marino",
    ST: "Sao Tome and Principe", SA: "Saudi Arabia", SN: "Senegal", RS: "Serbia", SC: "Seychelles",
    SL: "Sierra Leone", SG: "Singapore", SK: "Slovakia", SI: "Slovenia", SB: "Solomon Islands",
    SO: "Somalia", ZA: "South Africa", KR: "South Korea", SS: "South Sudan", ES: "Spain",
    LK: "Sri Lanka", SD: "Sudan", SR: "Suriname", SE: "Sweden", CH: "Switzerland",
    SY: "Syria", TW: "Taiwan", TJ: "Tajikistan", TZ: "Tanzania", TH: "Thailand",
    TL: "Timor-Leste", TG: "Togo", TO: "Tonga", TT: "Trinidad and Tobago", TN: "Tunisia",
    TR: "Turkey", TM: "Turkmenistan", TV: "Tuvalu", UG: "Uganda", UA: "Ukraine",
    AE: "United Arab Emirates", GB: "United Kingdom", US: "United States", UY: "Uruguay", UZ: "Uzbekistan",
    VG: "British Virgin Islands", VU: "Vanuatu", VA: "Vatican City", VE: "Venezuela", VN: "Vietnam", YE: "Yemen",
    ZM: "Zambia", ZW: "Zimbabwe"
  };

  var COUNTRY_ALIASES = {
    usa: "United States", "u.s.a.": "United States", "u.s.": "United States", america: "United States",
    uk: "United Kingdom", "u.k.": "United Kingdom", england: "United Kingdom",
    // "United Ki" -- one entry (#13426) has this exact truncated value stored
    // as-is in Firestore (a data-entry mistake, not a fixed convention), so
    // aliasing it here fixes display everywhere without needing a manual edit.
    "united ki": "United Kingdom",
    "south korea": "South Korea", korea: "South Korea", "republic of korea": "South Korea",
    "russian federation": "Russia", holland: "Netherlands", uae: "United Arab Emirates",
    "czech republic": "Czechia", "ivory coast": "Côte d'Ivoire", "cote d'ivoire": "Côte d'Ivoire",
    "republic of the congo": "Congo-Brazzaville", "democratic republic of the congo": "Congo-Kinshasa",
    "dr congo": "Congo-Kinshasa", drc: "Congo-Kinshasa", burma: "Myanmar"
  };

  var COUNTRY_NAME_SET = (function () {
    var set = {};
    Object.keys(COUNTRY_CODE_TO_NAME).forEach(function (code) {
      set[COUNTRY_CODE_TO_NAME[code].toLowerCase()] = COUNTRY_CODE_TO_NAME[code];
    });
    return set;
  })();

  // The sheet's "Release date" column is date-formatted, so cells holding a
  // bare year (e.g. 1996) publish as that serial number's date -- 1996 days
  // from Sheets' 1899-12-30 epoch is "June 18, 1905". The mapping is
  // invertible (days-since-epoch IS the original year), so decode it here
  // rather than showing thousands of bogus 1905 dates in the lightbox.
  var SHEET_MONTHS = { January: 0, February: 1, March: 2, April: 3, May: 4, June: 5, July: 6, August: 7, September: 8, October: 9, November: 10, December: 11 };
  function fixReleaseDate(raw) {
    var m = String(raw || "").match(/^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (19[0-1]\d)$/);
    if (!m) return raw;
    var serial = Math.round((Date.UTC(+m[3], SHEET_MONTHS[m[1]], +m[2]) - Date.UTC(1899, 11, 30)) / 86400000);
    return serial >= 1900 && serial <= 2100 ? String(serial) : raw;
  }

  function normalizeCountry(raw) {
    var v = String(raw || "").trim();
    if (!v) return "";
    if (v.length === 2 && COUNTRY_CODE_TO_NAME[v.toUpperCase()]) return COUNTRY_CODE_TO_NAME[v.toUpperCase()];
    var lower = v.toLowerCase();
    if (COUNTRY_NAME_SET[lower]) return COUNTRY_NAME_SET[lower];
    if (COUNTRY_ALIASES[lower]) return COUNTRY_ALIASES[lower];
    return v; // unrecognized — show whatever's there rather than hide it
  }

  var COUNTRY_NAME_TO_CODE = (function () {
    var map = {};
    Object.keys(COUNTRY_CODE_TO_NAME).forEach(function (code) {
      map[COUNTRY_CODE_TO_NAME[code]] = code;
    });
    return map;
  })();

  function countryIsoCode(countryName) {
    return COUNTRY_NAME_TO_CODE[countryName] || "";
  }

  function escapeHtml(str) {
    return String(str || "").replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function loadLightboxSizePref() {
    try {
      return localStorage.getItem(LIGHTBOX_SIZE_KEY) === "small" ? "small" : "large";
    } catch (e) {
      return "large";
    }
  }

  function saveLightboxSizePref(size) {
    try {
      localStorage.setItem(LIGHTBOX_SIZE_KEY, size);
    } catch (e) {}
  }

  function loadLightboxCropPref() {
    try {
      return localStorage.getItem(LIGHTBOX_CROP_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function saveLightboxCropPref(isCropped) {
    try {
      localStorage.setItem(LIGHTBOX_CROP_KEY, isCropped ? "1" : "0");
    } catch (e) {}
  }

  function loadTVCropPref() {
    try {
      return localStorage.getItem(TV_CROP_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function saveTVCropPref(isCropped) {
    try {
      localStorage.setItem(TV_CROP_KEY, isCropped ? "1" : "0");
    } catch (e) {}
  }

  function loadTVUnmutedPref() {
    try {
      return localStorage.getItem(TV_UNMUTED_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function saveTVUnmutedPref() {
    try {
      localStorage.setItem(TV_UNMUTED_KEY, "1");
    } catch (e) {}
  }

  // Same widen/shrink toggle the video-detail lightbox has (see
  // loadLightboxSizePref() above and .lightbox-panel.size-large in
  // styles.css, which this reuses -- TV Mode's own panel is the same
  // .lightbox-panel shape). Defaults to large, matching the lightbox.
  function loadTVSizePref() {
    try {
      return localStorage.getItem(TV_SIZE_KEY) === "small" ? "small" : "large";
    } catch (e) {
      return "large";
    }
  }

  function saveTVSizePref(size) {
    try {
      localStorage.setItem(TV_SIZE_KEY, size);
    } catch (e) {}
  }

  function saveLastTabPref(view) {
    try {
      localStorage.setItem(LAST_TAB_KEY, view);
    } catch (e) {}
  }

  var AUTOPLAY_KEY = "mvg-autoplay";

  function loadAutoplayPref() {
    try {
      return localStorage.getItem(AUTOPLAY_KEY) !== "off";
    } catch (e) {
      return true;
    }
  }

  function saveAutoplayPref(on) {
    try {
      localStorage.setItem(AUTOPLAY_KEY, on ? "on" : "off");
    } catch (e) {}
  }

  var ADMIN_NORMIE_KEY = "mvg-admin-view-as-normie";

  function loadAdminNormiePref() {
    try {
      return localStorage.getItem(ADMIN_NORMIE_KEY) === "on";
    } catch (e) {
      return false;
    }
  }

  function saveAdminNormiePref(on) {
    try {
      localStorage.setItem(ADMIN_NORMIE_KEY, on ? "on" : "off");
    } catch (e) {}
  }

  // True admin status (state.isAdmin) is untouched by this -- it's purely a
  // per-device display preference so an admin can see the site the way a
  // regular visitor does. Every admin-only UI visibility check should read
  // this instead of state.isAdmin directly; permission-bearing logic (e.g.
  // Firestore rule pre-checks, moderation click handlers) still reads
  // state.isAdmin itself since hiding a button doesn't revoke the ability.
  function adminUiActive() {
    return state.isAdmin && !state.viewAsNormie;
  }


  // Favorites/recently-viewed are localStorage-first (instant, works
  // signed-out) and pushed to Firestore too when signed in, so they sync
  // across devices. See syncFromFirestore()/pushToFirestore() below.
  var FAVORITES_KEY = "mvg-favorites";
  var RECENT_KEY = "mvg-recently-viewed";
  var RECENT_MAX = 12;
  var SHARE_FAVORITES_KEY = "mvg-share-favorites";
  // Optional taste signal (TV_GENRE_GROUPS keys, see above) collected at
  // onboarding and editable later in Settings -- feeds sampleDiscoverRows()'
  // weighting only, never a hard filter, and never drives search/browse/TV
  // Mode. Same localStorage-first-then-Firestore-sync shape as favorites.
  var PREFERRED_GENRES_KEY = "mvg-preferred-genres";

  function loadPreferredGenres() {
    try {
      var raw = JSON.parse(localStorage.getItem(PREFERRED_GENRES_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch (e) {
      return [];
    }
  }

  function savePreferredGenres(list) {
    try {
      localStorage.setItem(PREFERRED_GENRES_KEY, JSON.stringify(list));
    } catch (e) {}
  }

  function togglePreferredGenre(key) {
    var list = loadPreferredGenres();
    var idx = list.indexOf(key);
    if (idx === -1) list.push(key); else list.splice(idx, 1);
    savePreferredGenres(list);
    pushToFirestore();
    return list;
  }

  // Shared by the welcome gate's genre step and Settings' "Genres you
  // like" row -- same markup/behavior, two different mount points.
  function renderGenrePickGrid(container) {
    if (!container) return;
    var selected = loadPreferredGenres();
    container.innerHTML = TV_GENRE_GROUPS.map(function (g) {
      return '<button type="button" class="genre-pick-chip' + (selected.indexOf(g.key) !== -1 ? " active" : "") + '" data-genre-key="' + g.key + '">' + escapeHtml(g.label) + "</button>";
    }).join("");
  }

  function bindGenrePickGrid(container) {
    if (!container) return;
    container.addEventListener("click", function (e) {
      var btn = e.target.closest(".genre-pick-chip");
      if (!btn) return;
      togglePreferredGenre(btn.getAttribute("data-genre-key"));
      btn.classList.toggle("active");
      if (state.rows.length) renderDiscoverSection(state.rows);
    });
  }

  function loadFavorites() {
    try {
      var raw = JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch (e) {
      return [];
    }
  }

  function saveFavorites(list) {
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(list));
    } catch (e) {}
  }

  function isFavorite(rowNum) {
    return loadFavorites().indexOf(rowNum) !== -1;
  }

  function toggleFavorite(rowNum) {
    var list = loadFavorites();
    var idx = list.indexOf(rowNum);
    var nowFavorite = idx === -1;
    if (nowFavorite) list.push(rowNum);
    else list.splice(idx, 1);
    saveFavorites(list);
    pushToFirestore();
    return nowFavorite;
  }

  // Playlists: named lists of rowNums, same localStorage-first-then-
  // Firestore-sync shape as favorites (see pushToFirestore/
  // syncFromFirestore below) but multiple/named, so they need their own
  // key and array-of-objects shape rather than favorites' flat array.
  var PLAYLISTS_KEY = "mvg-playlists";

  function loadPlaylists() {
    try {
      var raw = JSON.parse(localStorage.getItem(PLAYLISTS_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch (e) {
      return [];
    }
  }

  function savePlaylists(list) {
    try {
      localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(list));
    } catch (e) {}
  }

  function findPlaylist(id) {
    var list = loadPlaylists();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function generatePlaylistId() {
    return "pl-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function createPlaylist(name, rowNums) {
    var list = loadPlaylists();
    var playlist = {
      id: generatePlaylistId(),
      name: (name || "").trim() || "Untitled Playlist",
      rowNums: rowNums ? rowNums.slice() : [],
      updatedAt: Date.now()
    };
    // Newest first -- every UI that lists playlists (My Playlists chip
    // row, the add-to-playlist popover) just reads storage order as-is,
    // so a brand-new playlist should already be at the front of it rather
    // than needing every consumer to separately re-sort by creation time.
    list.unshift(playlist);
    savePlaylists(list);
    pushToFirestore();
    return playlist;
  }

  function renamePlaylist(id, name) {
    if (id === MY_QUEUE_ID) return; // fixed name, see MY_QUEUE_ID below -- UI already hides the Rename button for it
    var list = loadPlaylists();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) {
        list[i].name = (name || "").trim() || list[i].name;
        list[i].updatedAt = Date.now();
        break;
      }
    }
    savePlaylists(list);
    pushToFirestore();
  }

  function deletePlaylist(id) {
    if (id === MY_QUEUE_ID) return; // can't delete My Queue, same as YouTube's Watch Later -- UI already hides the Delete button for it
    var list = loadPlaylists().filter(function (p) { return p.id !== id; });
    savePlaylists(list);
    pushToFirestore();
  }

  // "My Queue" -- YouTube's Watch Later, copied: a special playlist that
  // always exists, always sorts first everywhere playlists are listed, and
  // can't be renamed or deleted. It's otherwise a completely normal
  // playlist entry (same rowNums-array shape) so every existing playlist
  // function (findPlaylist, togglePlaylistEntry, the add-to-playlist
  // popover, TV Mode's Custom pane, etc.) already works with it for free --
  // this only adds the "always exists" and "always first" guarantees.
  var MY_QUEUE_ID = "my-queue";
  var MY_QUEUE_NAME = "My Queue";

  // Idempotent -- safe to call as often as needed (finishLoad() alone can
  // run twice, see fetchData()'s cache-then-network race). Prepends rather
  // than appends so it's first even before any display-time sort runs.
  function ensureMyQueue() {
    var list = loadPlaylists();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === MY_QUEUE_ID) return;
    }
    list.unshift({ id: MY_QUEUE_ID, name: MY_QUEUE_NAME, rowNums: [], updatedAt: Date.now() });
    savePlaylists(list);
  }

  // The add-to-playlist popover (where My Queue is still just the first
  // entry in one flat list) should read through this instead of
  // loadPlaylists() directly, so My Queue sorts first regardless of
  // storage order -- a Firestore merge (syncFromFirestore()) could
  // otherwise put a remote playlist ahead of it.
  function loadPlaylistsForDisplay() {
    var list = loadPlaylists();
    var queue = null;
    var rest = [];
    list.forEach(function (p) {
      if (p.id === MY_QUEUE_ID) queue = p; else rest.push(p);
    });
    return queue ? [queue].concat(rest) : rest;
  }

  // The Playlists page's two chip rows read through this instead --
  // My Queue excluded entirely (it gets its own fixed section, see
  // renderPlaylistsMyQueue()), everything else split by the isDefault flag
  // (see seedDefaultPlaylists()/backfillDefaultPlaylistFlags()).
  function loadPlaylistsGroupedForDisplay() {
    var list = loadPlaylists();
    var defaults = [];
    var custom = [];
    list.forEach(function (p) {
      if (p.id === MY_QUEUE_ID) return;
      (p.isDefault ? defaults : custom).push(p);
    });
    return { defaults: defaults, custom: custom };
  }

  // One-time default playlists, seeded for every browser/account the
  // first time the catalog loads -- a starter set of well-known director
  // filmographies, built exactly like any playlist a visitor could make
  // themselves (same rowNums-array shape, fully theirs to rename or
  // delete afterward -- deleting one doesn't come back, since the
  // DEFAULT_PLAYLISTS_SEEDED_KEY flag below only ever fires this once).
  var DEFAULT_PLAYLIST_DIRECTORS = [
    "Michel Gondry", "Chris Cunningham", "Spike Jonze", "Mark Romanek",
    "Jonathan Glazer", "Anton Corbijn", "Stephane Sednaoui", "Hype Williams",
    "Joseph Kahn", "Mark Pellington", "Marc Webb", "Floria Sigismondi",
    "David Fincher", "Jonas Akerlund", "Hammer and Tongs", "Marty Callner"
  ];
  var DEFAULT_PLAYLISTS_SEEDED_KEY = "mvg-default-playlists-seeded";

  // Stamps isDefault:true (added when the Default/My Playlists split
  // shipped) onto any playlist matching a known director name that
  // doesn't have it yet -- covers playlists seeded by an earlier version
  // of this feature, before the flag existed. Deliberately NOT gated
  // behind a "ran once" localStorage flag: it's cheap and idempotent (a
  // playlist that already has the flag is untouched), and it needs to
  // keep re-running on every load/sync, not just the first one -- a
  // signed-in account can have pre-flag duplicates arrive well after this
  // device's own local state was already considered "done" (see
  // dedupeDefaultPlaylists() below for the full story; this was
  // originally gated the same way and that's exactly what let already-
  // fixed accounts re-accumulate duplicates on their next Firestore sync).
  function backfillDefaultPlaylistFlags() {
    var list = loadPlaylists();
    var changed = false;
    list.forEach(function (p) {
      if (!p.isDefault && DEFAULT_PLAYLIST_DIRECTORS.indexOf(p.name) !== -1) {
        p.isDefault = true;
        changed = true;
      }
    });
    if (changed) { savePlaylists(list); pushToFirestore(); }
  }

  function defaultPlaylistId(directorName) {
    return "pl-default-" + slugify(directorName);
  }

  // Merges duplicate default playlists sharing the same name into a
  // single entry per director -- unions their rowNums and re-ids it to
  // the deterministic id (defaultPlaylistId()) so it also naturally
  // de-dupes against any other device's copy on the next sync. Random
  // ids (the old behavior) meant two devices seeding independently
  // produced two full sets that syncFromFirestore()'s by-id merge
  // couldn't recognize as the same playlist -- deterministic ids fix
  // that going forward, but any devices/sessions that haven't picked up
  // this code yet keep writing old-style duplicates in the meantime.
  // That's exactly why this can't be a one-time pass gated behind a
  // localStorage flag the way it first shipped: a signed-in account
  // syncing from a not-yet-updated device can reintroduce duplicates
  // *after* this device already ran its "one-time" cleanup, and with a
  // flag already set, they'd never get cleaned up again. Cheap and
  // idempotent instead (a no-op once nothing's actually duplicated), so
  // it just re-runs on every load/sync until every device is caught up.
  function dedupeDefaultPlaylists() {
    var list = loadPlaylists();
    var byName = {};
    var changed = false;
    var deduped = list.filter(function (p) {
      if (!p.isDefault) return true;
      if (!byName[p.name]) { byName[p.name] = p; return true; }
      var kept = byName[p.name];
      p.rowNums.forEach(function (n) {
        if (kept.rowNums.indexOf(n) === -1) kept.rowNums.push(n);
      });
      changed = true;
      return false; // drop this duplicate, its rowNums already merged into `kept`
    });
    deduped.forEach(function (p) {
      if (!p.isDefault) return;
      var newId = defaultPlaylistId(p.name);
      if (p.id !== newId) { p.id = newId; changed = true; }
    });
    if (changed) { savePlaylists(deduped); pushToFirestore(); }
  }

  function seedDefaultPlaylists(rows) {
    var alreadySeeded;
    try { alreadySeeded = !!localStorage.getItem(DEFAULT_PLAYLISTS_SEEDED_KEY); } catch (e) { return; }

    if (!alreadySeeded) {
      var list = loadPlaylists();
      var added = false;

      DEFAULT_PLAYLIST_DIRECTORS.forEach(function (directorName) {
        var target = normalizeCreditName(directorName, false);
        // rowNum-ascending (catalog order) rather than sheet row order --
        // reads as oldest-to-newest per director, a reasonable default
        // for a filmography.
        var rowNums = rows
          .filter(function (r) { return hasVideo(r) && normalizeCreditName(r.director, true) === target; })
          .sort(function (a, b) { return parseInt(a.rowNum, 10) - parseInt(b.rowNum, 10); })
          .map(function (r) { return r.rowNum; });
        if (!rowNums.length) return; // nothing in the catalog yet -- skip rather than seed an empty playlist
        list.push({
          // Deterministic (not generatePlaylistId()'s random id) so
          // seeding independently on a second device produces the SAME
          // id for the "same" default playlist -- syncFromFirestore()'s
          // by-id merge can then actually recognize them as one playlist
          // instead of quietly appending a second full set of all 16.
          id: defaultPlaylistId(directorName),
          name: directorName,
          rowNums: rowNums,
          updatedAt: Date.now(),
          isDefault: true
        });
        added = true;
      });

      try { localStorage.setItem(DEFAULT_PLAYLISTS_SEEDED_KEY, "1"); } catch (e) {}
      if (added) { savePlaylists(list); pushToFirestore(); }
    }

    // Always -- not just on a fresh seed -- since `list` (or a signed-in
    // account's Firestore data generally) can already carry old-style
    // duplicates/un-flagged defaults regardless of whether THIS device
    // has seeded before. Both are cheap no-ops when there's nothing to
    // fix.
    backfillDefaultPlaylistFlags();
    dedupeDefaultPlaylists();
  }

  // Returns the new "is in this playlist" state, mirroring toggleFavorite().
  function togglePlaylistEntry(id, rowNum) {
    var list = loadPlaylists();
    var nowIn = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) {
        var idx = list[i].rowNums.indexOf(rowNum);
        if (idx === -1) { list[i].rowNums.push(rowNum); nowIn = true; }
        else { list[i].rowNums.splice(idx, 1); nowIn = false; }
        list[i].updatedAt = Date.now();
        break;
      }
    }
    savePlaylists(list);
    pushToFirestore();
    return nowIn;
  }

  // Bulk variant for the Search Selection bar -- only ever ADDS rows
  // (skips ones already present), never removes, unlike
  // togglePlaylistEntry()'s single-row toggle. A mixed "3 of these 12 are
  // already in the playlist" selection has no sensible single toggle
  // direction, so bulk add is deliberately one-way.
  function bulkAddRowsToPlaylist(id, rowNums) {
    var list = loadPlaylists();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) {
        rowNums.forEach(function (n) {
          if (list[i].rowNums.indexOf(n) === -1) list[i].rowNums.push(n);
        });
        list[i].updatedAt = Date.now();
        break;
      }
    }
    savePlaylists(list);
    pushToFirestore();
  }

  function loadRecentlyViewed() {
    try {
      var raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch (e) {
      return [];
    }
  }

  function pushRecentlyViewed(rowNum) {
    var list = loadRecentlyViewed().filter(function (n) { return n !== rowNum; });
    list.unshift(rowNum);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
    } catch (e) {}
    pushToFirestore();
  }

  // Fire-and-forget: local writes should never wait on the network, and this
  // fires on every favorite/view so silent failure (offline, rules issue) is
  // the right behavior rather than surfacing an error to the user.
  function pushToFirestore() {
    if (!currentUser) return;
    db.collection("users").doc(currentUser.uid).set({
      favorites: loadFavorites(),
      recentlyViewed: loadRecentlyViewed(),
      playlists: loadPlaylists(),
      preferredGenres: loadPreferredGenres()
    }, { merge: true }).catch(function (err) {
      console.error("Firestore sync (push) failed:", err);
    });
    if (isSharingFavorites()) pushPublicFavorites();
  }

  // Whether this browser has turned on the public favorites link (see
  // shareFavoritesBtn) -- a local-only convenience flag, not a security
  // boundary (that's firestore.rules' job on /publicFavorites/{uid}).
  function isSharingFavorites() {
    try {
      return localStorage.getItem(SHARE_FAVORITES_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  // /publicFavorites/{uid} is a separate, world-readable doc from the
  // private /users/{uid} one -- keeps recentlyViewed out of anything a
  // share link could expose. Called both when the user turns sharing on
  // and (via pushToFirestore, whenever sharing is already on) on every
  // favorite change after that, so the shared link stays current.
  function pushPublicFavorites() {
    if (!currentUser) return;
    db.collection("publicFavorites").doc(currentUser.uid).set({
      favorites: loadFavorites(),
      displayName: currentUser.displayName || "",
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }).catch(function (err) {
      console.error("Publishing shared favorites failed:", err);
    });
  }

  function deletePublicFavorites() {
    if (!currentUser) return Promise.resolve();
    return db.collection("publicFavorites").doc(currentUser.uid).delete().catch(function (err) {
      console.error("Removing shared favorites failed:", err);
    });
  }

  // Runs once per sign-in: reconciles this browser's local data with
  // whatever's already saved for this account, so signing in on a fresh
  // device doesn't wipe out favorites picked up elsewhere (or vice versa).
  function syncFromFirestore() {
    if (!currentUser) return;
    db.collection("users").doc(currentUser.uid).get().then(function (doc) {
      var remote = doc.exists ? doc.data() : {};
      var remoteFavorites = Array.isArray(remote.favorites) ? remote.favorites : [];
      var remoteRecent = Array.isArray(remote.recentlyViewed) ? remote.recentlyViewed : [];
      var remotePlaylists = Array.isArray(remote.playlists) ? remote.playlists : [];
      var remoteGenres = Array.isArray(remote.preferredGenres) ? remote.preferredGenres : [];
      showVoterName = !!remote.showVoterName;
      applyVoterNameToggle();
      voteCredits = typeof remote.voteCredits === "number" ? remote.voteCredits : 0;
      applyVoteCreditsField();
      currentUsername = remote.username || null;
      applyUsernameSettingsField();
      if (!currentUsername) openUsernamePromptModal();
      var localFavorites = loadFavorites();
      var localRecent = loadRecentlyViewed();
      var localPlaylists = loadPlaylists();

      var mergedFavorites = remoteFavorites.concat(
        localFavorites.filter(function (id) { return remoteFavorites.indexOf(id) === -1; })
      );
      var mergedRecent = remoteRecent.length ? remoteRecent : localRecent;
      var mergedGenres = remoteGenres.length ? remoteGenres : loadPreferredGenres();
      // Remote wins for a playlist that exists on both (by id); local-only
      // playlists (created signed-out, or on a device that hasn't synced
      // yet) get appended rather than dropped.
      var remotePlaylistIds = remotePlaylists.map(function (p) { return p.id; });
      var mergedPlaylists = remotePlaylists.concat(
        localPlaylists.filter(function (p) { return remotePlaylistIds.indexOf(p.id) === -1; })
      );

      saveFavorites(mergedFavorites);
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(mergedRecent.slice(0, RECENT_MAX)));
      } catch (e) {}
      savePlaylists(mergedPlaylists);
      ensureMyQueue(); // in case neither side had one yet (pre-feature account, fresh device)
      // A remote copy from a device/session that hasn't picked up the
      // deterministic default-playlist ids yet can reintroduce duplicates
      // right here -- same cheap/idempotent cleanup seedDefaultPlaylists()
      // runs on every load, needed again after every sync for the same
      // reason (see dedupeDefaultPlaylists() for the full story).
      backfillDefaultPlaylistFlags();
      dedupeDefaultPlaylists();
      savePreferredGenres(mergedGenres);

      pushToFirestore();
      renderFavoritesStrip(state.rows);
      renderRecentList(state.rows);
      renderPlaylistsPage();
      renderTVCustomPane();
      renderMyQueueStrip();
      renderGenrePickGrid(els.settingsGenrePickGrid);
      if (state.rows.length) renderDiscoverSection(state.rows);
    }).catch(function (err) {
      console.error("Firestore sync (pull) failed:", err);
    });
  }

  // localStorage caps out around 5-10MB per origin -- the ~22MB snapshot
  // blew straight through that, so every single visit silently failed to
  // cache (the try/catch swallowed the QuotaExceededError) and re-fetched
  // the full file over the network every time. IndexedDB's quota is a
  // fraction of free disk space, easily enough headroom, so this switches
  // the cache there instead -- same one-key-holds-the-whole-blob shape,
  // just async now.
  var CACHE_DB_NAME = "mvg-cache";
  var CACHE_STORE = "kv";

  function openCacheDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error("IndexedDB unavailable")); return; }
      var req = indexedDB.open(CACHE_DB_NAME, 1);
      req.onupgradeneeded = function () {
        req.result.createObjectStore(CACHE_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function saveCache(rows) {
    openCacheDb().then(function (db) {
      var tx = db.transaction(CACHE_STORE, "readwrite");
      tx.objectStore(CACHE_STORE).put({ rows: rows, savedAt: Date.now() }, CACHE_KEY);
    }).catch(function (err) {
      console.error("Cache save failed:", err);
    });
  }

  // Resolves to null on any failure (unsupported/blocked storage, empty
  // cache, corrupt entry) rather than rejecting -- callers treat "no cache"
  // and "cache read failed" the same way, so there's no need to distinguish.
  function loadCache() {
    return openCacheDb().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(CACHE_STORE, "readonly");
        var req = tx.objectStore(CACHE_STORE).get(CACHE_KEY);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { resolve(null); };
      });
    }).catch(function () {
      return null;
    });
  }

  function setStatus(message, opts) {
    opts = opts || {};
    els.status.classList.toggle("error", !!opts.error);
    els.status.innerHTML = opts.spinner
      ? '<span class="spinner-small"></span><span>' + escapeHtml(message) + "</span>"
      : escapeHtml(message);
  }

  function showLoadingBar() {
    els.loadingBar.classList.remove("is-indeterminate", "is-done");
    els.loadingBarFill.style.width = "0%";
    els.loadingBar.hidden = false;
    // The thin top bar is easy to miss, especially on phones -- the banner
    // below the header is a bigger, harder-to-miss version of the same
    // progress, shown/hidden on the same schedule. CSS keeps it mobile-only.
    els.loadingBanner.classList.remove("is-done");
    els.loadingBannerPercent.textContent = "0%";
    els.loadingBanner.hidden = false;
  }

  function updateLoadingBar(fraction) {
    var pct = Math.max(2, Math.min(100, Math.round(fraction * 100)));
    els.loadingBarFill.style.width = pct + "%";
    els.loadingBannerPercent.textContent = pct + "%";
  }

  function hideLoadingBar() {
    els.loadingBarFill.style.width = "100%";
    els.loadingBar.classList.add("is-done");
    els.loadingBannerPercent.textContent = "100%";
    els.loadingBanner.classList.add("is-done");
    setTimeout(function () {
      els.loadingBar.hidden = true;
      els.loadingBanner.hidden = true;
    }, 300);
  }

  // Same result as fetch(url).then(r => r.json()), but reports download
  // progress along the way -- the ~13k-row snapshot is a single multi-hundred-KB
  // JSON file with no natural progress events otherwise, which on a slow
  // connection can otherwise leave visitors staring at a bare spinner for a
  // while. Falls back to the indeterminate sweep (no onProgress calls) when
  // the browser can't stream the body. Progress is measured against
  // approxTotalBytes (the *decompressed* size) rather than the Content-Length
  // header -- now that the snapshot is served gzip-encoded, Content-Length
  // reflects the compressed transfer size while the bytes read off the stream
  // are the decompressed ones the browser hands back, so the two no longer
  // agree.
  function fetchJsonWithProgress(url, approxTotalBytes, onProgress) {
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      if (!res.body) return res.json();

      var reader = res.body.getReader();
      var chunks = [];
      var received = 0;

      function pump() {
        return reader.read().then(function (result) {
          if (result.done) {
            var text = new TextDecoder("utf-8").decode(
              chunks.reduce(function (acc, chunk) {
                var merged = new Uint8Array(acc.length + chunk.length);
                merged.set(acc);
                merged.set(chunk, acc.length);
                return merged;
              }, new Uint8Array(0))
            );
            return JSON.parse(text);
          }
          chunks.push(result.value);
          received += result.value.length;
          onProgress(Math.min(1, received / approxTotalBytes));
          return pump();
        });
      }
      return pump();
    });
  }

  function fetchData() {
    // Cache read (IndexedDB) and the network fetch both start immediately,
    // in parallel -- the cache is only there to show something instantly
    // while the network is still in flight, so it shouldn't add its own
    // latency in front of the request that actually matters.
    var cached = null;
    var networkDone = false;

    loadCache().then(function (c) {
      cached = c;
      if (networkDone) return; // network already won the race -- nothing to do
      if (cached && cached.rows && cached.rows.length) {
        state.rows = cached.rows;
        setStatus("Showing cached data from " + new Date(cached.savedAt).toLocaleString() + " — refreshing…", { spinner: true });
        finishLoad();
      } else {
        setStatus("Loading database…", { spinner: true });
      }
    });

    showLoadingBar();
    var sawProgress = false;

    fetchJsonWithProgress(SNAPSHOT_URL, SNAPSHOT_APPROX_BYTES, function (fraction) {
      sawProgress = true;
      updateLoadingBar(fraction);
    })
      .then(function (rows) {
        // Snapshot is already in cleanRows()'s exact shape (built by
        // publishSnapshot()/scripts/publish-snapshot.js) -- no mapping needed.
        networkDone = true;
        state.rows = rows;
        saveCache(state.rows);
        setStatus(state.rows.length ? "" : "No entries found.");
        hideLoadingBar();
        finishLoad();
      })
      .catch(function (err) {
        networkDone = true;
        console.error("Snapshot load error:", err);
        els.loadingBar.hidden = true;
        els.loadingBanner.hidden = true;
        if (cached && cached.rows && cached.rows.length) {
          setStatus("Showing cached data from " + new Date(cached.savedAt).toLocaleString() + " — couldn't reach the latest snapshot.");
        } else {
          setStatus("Couldn't load the database. Please try again later.", { error: true });
        }
      });

    // If bytes never came through (streaming unsupported, or no
    // Content-Length to compute a fraction from), switch to the
    // indeterminate sweep instead of leaving the bar frozen at 0%.
    setTimeout(function () {
      if (!sawProgress && !els.loadingBar.hidden) els.loadingBar.classList.add("is-indeterminate");
    }, 150);
  }

  function finishLoad() {
    prepareRowsForSearch(state.rows);
    buildCategoryChips(state.rows);
    updateCategoryChipsActive();
    buildYearOptions(state.rows);
    els.yearFilter.value = state.year;
    buildGenreOptions(state.rows);
    els.genreFilter.value = state.genre;
    buildCountryOptions(state.rows);
    els.countryFilter.value = state.country;
    buildSubmitDropdowns(state.rows);
    updateSubtitleStats(state.rows);
    state.recentSet = computeRecentSet(state.rows);
    renderLatestStrip(state.rows);
    renderFeaturedStrip(state.rows);
    renderRecentList(state.rows);
    renderFavoritesStrip(state.rows);
    renderSpotlightSidebar(state.rows);
    renderExtraPicksSections(state.rows);
    ensureMyQueue();
    renderMyQueueStrip();
    seedDefaultPlaylists(state.rows);
    renderSidebarPlaylists();
    updateThumbCheckBadge();
    startViewersChoice();
    renderDiscoverSection(state.rows);
    render();
    applyDeepLinkFromHash();
    applyFavoritesShareFromHash();
    applyProfileDeepLinkFromHash();
    applyTVDeepLinkFromHash();
    updateStripRowHeightVar();
    startWelcomeThumbField();
  }

  // Video thumbnails drifting outward from center behind the welcome
  // gate's buttons -- see .welcome-gate-thumb/@keyframes welcome-thumb-fly
  // in styles.css for the actual animation, this just picks the videos and
  // sets each one's random trajectory. Waits for the catalog rather than
  // running at page-load time. Two independent things race to populate
  // this (the catalog finishing load vs. the gate actually being shown,
  // via the first auth callback) and either order is possible, so this is
  // called from both places and guarded to build the field only once --
  // deliberately NOT gated on the gate's current visibility, since
  // finishLoad() can genuinely run before that first auth callback lands.
  var welcomeThumbFieldBuilt = false;
  function startWelcomeThumbField() {
    if (welcomeThumbFieldBuilt || !state.rows.length || !els.welcomeGateThumbfield) return;
    var candidates = state.rows.filter(hasVideo);
    if (!candidates.length) return;
    welcomeThumbFieldBuilt = true;
    var pool = shuffle(candidates).slice(0, 16);
    var maxDist = Math.max(window.innerWidth, window.innerHeight) * 0.75;
    var html = pool.map(function (row) {
      var src = getRowThumbUrl(row);
      if (!src) return "";
      var angle = Math.random() * Math.PI * 2;
      var dist = maxDist * (0.6 + Math.random() * 0.4);
      var tx = Math.cos(angle) * dist;
      var ty = Math.sin(angle) * dist;
      var w = 90 + Math.random() * 90;
      var dur = 6 + Math.random() * 6;
      var delay = -Math.random() * dur; // negative = starts mid-flight, not all launching from center at once
      return '<img class="welcome-gate-thumb" src="' + escapeHtml(src) + '" alt="" loading="lazy" style="' +
        "--tx:" + tx.toFixed(0) + "px; --ty:" + ty.toFixed(0) + "px; --w:" + w.toFixed(0) + "px; " +
        "--dur:" + dur.toFixed(2) + "s; --delay:" + delay.toFixed(2) + "s;" + '">';
    }).join("");
    els.welcomeGateThumbfield.innerHTML = html;
  }

  window.addEventListener("resize", function () {
    if (!els.spotlightSidebar.hidden) positionSpotlightSidebar();
    updateTopBarHeightVar();
    updateStripRowHeightVar();
  });

  // The top bar is sticky (see styles.css), so the left sidebar rail and the
  // sticky search/tabs row both need to sit exactly below it rather than
  // overlapping -- measured instead of hardcoded since the top bar's height
  // isn't fixed (wraps differently at narrow widths, social icons hide on
  // mobile, etc.).
  function updateTopBarHeightVar() {
    var topBar = document.querySelector(".top-bar");
    if (!topBar) return;
    document.documentElement.style.setProperty("--topbar-h", topBar.getBoundingClientRect().height + "px");
  }
  updateTopBarHeightVar();

  // Latest/Featured/Favorites' collapsed grid (desktop only, see
  // styles.css) used to crop at a flat 380px guess, which cut the second
  // row's caption text off partway through instead of showing two full
  // rows -- a card's actual height depends on the thumb's rendered width
  // (16:9, and the grid's auto-fill column count changes with viewport
  // width), so it's measured the same way --topbar-h is instead of another
  // fixed guess. Only meaningful on desktop, where that crop applies.
  function updateStripRowHeightVar() {
    var card = document.querySelector("#featuredStrip .media-strip-card, #latestStrip .media-strip-card");
    if (!card) return;
    document.documentElement.style.setProperty("--strip-row-h", card.getBoundingClientRect().height + "px");
  }

  function get(row, key) {
    return (row[key] || "").trim();
  }

  // Prefer the split Genre 1/2/3 columns; fall back to a single ";"-separated Genre column.
  function readGenres(row) {
    var out = [];
    ["Genre 1", "Genre 2", "Genre 3"].forEach(function (k) {
      var v = get(row, k);
      if (v) out.push(v);
    });
    if (!out.length) {
      var legacy = get(row, "Genre");
      if (legacy) out = legacy.split(";").map(function (s) { return s.trim(); }).filter(Boolean);
    }
    // dedupe, preserve order
    var seen = {};
    return out.filter(function (g) { if (seen[g]) return false; seen[g] = true; return true; });
  }

  // "Picks By" column: a comma/pipe-separated list of curator ids (e.g.
  // "maui|jane"), each one matched against EXTRA_PICK_CURATORS' id field
  // below to decide which additional "{name}'s Picks" sidebar section(s)
  // (if any -- see renderExtraPicksSections()) a video shows up in.
  // Independent of the existing single-curator "Spotlight" column/Maui's
  // Picks, which is unaffected.
  function parsePicksBy(raw) {
    return raw
      ? raw.split(/[|,]/).map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean)
      : [];
  }

  function cleanRows(rawRows) {
    return rawRows
      .map(function (row) {
        var artist = get(row, "Artist");
        var song = get(row, "Song Title");
        var director = get(row, "Director");
        return {
          rowNum: get(row, "Row #"),
          artist: artist,
          song: song,
          director: director,
          category: get(row, "Category"),
          youtube: get(row, "YouTube Link"),
          mvg: get(row, "MVG Link"),
          year: get(row, "Year"),
          releaseDate: fixReleaseDate(get(row, "Release date")),
          studio: get(row, "Studio"),
          producer: get(row, "Producer"),
          dp: get(row, "DP"),
          editor: get(row, "Editor"),
          choreographer: get(row, "Choreographer"),
          country: get(row, "Country"),
          genres: readGenres(row),
          description: get(row, "Description"),
          feature: /^(true|yes|y|1|x)$/i.test(get(row, "Feature")),
          spotlight: /^(true|yes|y|1|x)$/i.test(get(row, "Spotlight")),
          sponsored: /^(true|yes|y|1|x)$/i.test(get(row, "Sponsored")),
          picksBy: parsePicksBy(get(row, "Picks By")),
          // Precomputed once so search doesn't re-lowercase/concatenate these
          // on every keystroke across 12,000+ rows. Covers the named-person/
          // crew fields plus the description writeup, so things like "blue,"
          // "dancing," or a specific visual effect mentioned in a video's
          // description are searchable too, not just who made it. Genre/
          // Country are left out since those already have their own filter
          // dropdowns.
          searchHaystack: [
            artist, song, director,
            get(row, "Producer"), get(row, "DP"), get(row, "Editor"),
            get(row, "Choreographer"), get(row, "Studio"),
            get(row, "Description")
          ].join(" ").toLowerCase()
        };
      })
      .filter(function (row) {
        return row.artist !== "" || row.song !== "";
      });
  }

  // Strips accents ("Åkerlund" -> "akerlund") so search doesn't require typing
  // the exact diacritic -- NFD decomposition splits a letter from its
  // combining accent mark, then the accent marks (U+0300-U+036f) are dropped.
  function normalizeText(s) {
    return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  }

  // Precomputed once per row when data loads (not per keystroke): an
  // accent-stripped haystack for fast substring search, and a deduped list of
  // individual words from just the name-ish fields (not the full haystack,
  // which includes descriptions) for the fuzzy-typo fallback below -- keeping
  // that list short keeps fuzzy matching cheap.
  function prepareRowsForSearch(rows) {
    rows.forEach(function (row) {
      row.searchHaystackNorm = normalizeText(row.searchHaystack);
      var nameText = [row.artist, row.song, row.director, row.producer, row.dp, row.editor, row.choreographer, row.studio].join(" ");
      var seen = {};
      row.nameWords = normalizeText(nameText).split(/\s+/).filter(function (w) {
        if (w.length < 3 || seen[w]) return false;
        seen[w] = true;
        return true;
      });
    });
  }

  // Classic edit-distance DP, but bails out early once a row's minimum
  // possible distance already exceeds maxDist -- across 13k rows x several
  // words each, that pruning is what keeps this affordable.
  function levenshteinWithinBound(a, b, maxDist) {
    if (Math.abs(a.length - b.length) > maxDist) return false;
    var la = a.length, lb = b.length;
    var prev = new Array(lb + 1);
    for (var j = 0; j <= lb; j++) prev[j] = j;
    for (var i = 1; i <= la; i++) {
      var curr = [i];
      var rowMin = i;
      for (var j2 = 1; j2 <= lb; j2++) {
        var cost = a.charAt(i - 1) === b.charAt(j2 - 1) ? 0 : 1;
        var val = Math.min(prev[j2] + 1, curr[j2 - 1] + 1, prev[j2 - 1] + cost);
        curr[j2] = val;
        if (val < rowMin) rowMin = val;
      }
      if (rowMin > maxDist) return false;
      prev = curr;
    }
    return prev[lb] <= maxDist;
  }

  function fuzzyTokenMatch(token, words) {
    var maxDist = token.length <= 6 ? 1 : 2;
    for (var i = 0; i < words.length; i++) {
      if (levenshteinWithinBound(token, words[i], maxDist)) return true;
    }
    return false;
  }

  // Per-query-string plan, cached until the query text changes: which tokens
  // to look for, and which of those tokens get the (slower) fuzzy fallback --
  // only tokens with *zero* exact matches anywhere in the catalog, so a
  // normal query (real matches exist) never pays the fuzzy cost at all, and
  // only a genuine typo/near-miss like "ackerlund" for "Åkerlund" does.
  var queryPlanCache = { query: null, tokens: [], fuzzyEnabled: [] };
  function getQueryPlan(q) {
    if (queryPlanCache.query === q) return queryPlanCache;
    var tokens = normalizeText(q).split(/\s+/).filter(Boolean);
    var fuzzyEnabled = tokens.map(function (t) {
      if (t.length < 4) return false; // too short to fuzz safely
      for (var i = 0; i < state.rows.length; i++) {
        if (state.rows[i].searchHaystackNorm.indexOf(t) !== -1) return false;
      }
      return true;
    });
    queryPlanCache = { query: q, tokens: tokens, fuzzyEnabled: fuzzyEnabled };
    return queryPlanCache;
  }

  // Tokenized, order-independent, cross-field search: every word in the query
  // must appear *somewhere* across artist/song/director combined — so
  // "romanek hurt" matches director "Mark Romanek" + song "Hurt", and
  // "mark romanek" / "romanek mark" both match the same entries. Accent-
  // insensitive, with a fuzzy fallback for near-miss spellings (see above).
  function matchesQuery(row, q) {
    if (!q) return true;
    var plan = getQueryPlan(q);
    if (!plan.tokens.length) return true;
    return plan.tokens.every(function (t, idx) {
      if (row.searchHaystackNorm.indexOf(t) !== -1) return true;
      return plan.fuzzyEnabled[idx] && fuzzyTokenMatch(t, row.nameWords);
    });
  }

  function viewFieldFor(row) {
    if (state.view === "director") return row.director;
    if (state.view === "artist") return row.artist;
    return row.song;
  }

  function matchesLetter(row) {
    if (!state.activeLetter) return true;
    return letterBucket(viewFieldFor(row)) === state.activeLetter;
  }

  function matchesYear(row) {
    if (!state.year) return true;
    if (state.tvFilterMode) return tvYearBucketForRow(row) === state.year;
    if (state.year === YEAR_NONE) return !row.year;
    return row.year === state.year;
  }

  function matchesGenre(row) {
    if (!state.genre) return true;
    if (state.tvFilterMode) return tvGenreGroupsForRow(row).indexOf(state.genre) !== -1;
    var genres = row.genres || [];
    if (state.genre === GENRE_NONE) return !genres.length;
    return genres.indexOf(state.genre) !== -1;
  }

  function matchesCountry(row) {
    if (!state.country) return true;
    if (state.country === COUNTRY_NONE) return !row.country;
    return normalizeCountry(row.country) === state.country;
  }

  function matchesBaseFilters(row) {
    if (state.category && row.category !== state.category) return false;
    if (!matchesYear(row)) return false;
    if (!matchesGenre(row)) return false;
    if (!matchesCountry(row)) return false;
    if (state.mvgOnly && !row.mvg) return false;
    return matchesQuery(row, state.query);
  }

  function matchesFilters(row) {
    if (!matchesBaseFilters(row)) return false;
    return matchesLetter(row);
  }

  function hasActiveFilters() {
    return !!(state.category || state.year || state.genre || state.country || state.mvgOnly || state.activeLetter);
  }

  function clearAllFilters() {
    state.category = "";
    state.year = "";
    state.genre = "";
    state.country = "";
    state.mvgOnly = false;
    state.activeLetter = null;
    state.query = "";
    els.search.value = "";
    updateCategoryChipsActive();
    els.yearFilter.value = "";
    els.genreFilter.value = "";
    els.countryFilter.value = "";
    els.mvgOnlyToggle.checked = false;
  }

  function buildCategoryChips(rows) {
    var counts = {};
    rows.forEach(function (r) {
      if (r.category) counts[r.category] = (counts[r.category] || 0) + 1;
    });
    var cats = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
    var html = '<button type="button" class="chip active" data-category="">All (' + rows.length + ")</button>";
    cats.forEach(function (c) {
      html += '<button type="button" class="chip" data-category="' + escapeHtml(c) + '">' + escapeHtml(c) + " (" + counts[c] + ")</button>";
    });
    els.categoryFilters.innerHTML = html;
  }

  function yearSortKey(y) {
    var m = String(y).match(/\d{4}/);
    return m ? parseInt(m[0], 10) : 0;
  }

  function buildYearOptions(rows) {
    var counts = {};
    var blankCount = 0;
    rows.forEach(function (r) {
      if (!r.year) { blankCount++; return; }
      counts[r.year] = (counts[r.year] || 0) + 1;
    });
    var years = Object.keys(counts).sort(function (a, b) { return yearSortKey(b) - yearSortKey(a); });
    var html = '<option value="">All Years</option>';
    if (blankCount) html += '<option value="' + YEAR_NONE + '">No Year Listed (' + blankCount + ")</option>";
    years.forEach(function (y) {
      html += '<option value="' + escapeHtml(y) + '">' + escapeHtml(y) + " (" + counts[y] + ")</option>";
    });
    els.yearFilter.innerHTML = html;
  }

  els.yearFilter.addEventListener("change", function () {
    state.year = els.yearFilter.value;
    render();
  });

  function buildGenreOptions(rows) {
    var counts = {};
    var blankCount = 0;
    rows.forEach(function (r) {
      var genres = r.genres || [];
      if (!genres.length) { blankCount++; return; }
      genres.forEach(function (g) { counts[g] = (counts[g] || 0) + 1; });
    });
    var genres = Object.keys(counts).sort(function (a, b) {
      if (counts[b] !== counts[a]) return counts[b] - counts[a];
      return a.localeCompare(b);
    });
    var html = '<option value="">All Genres</option>';
    if (blankCount) html += '<option value="' + GENRE_NONE + '">No Genre Listed (' + blankCount + ")</option>";
    genres.forEach(function (g) {
      html += '<option value="' + escapeHtml(g) + '">' + escapeHtml(g) + " (" + counts[g] + ")</option>";
    });
    els.genreFilter.innerHTML = html;
  }

  els.genreFilter.addEventListener("change", function () {
    state.genre = els.genreFilter.value;
    render();
  });

  function buildCountryOptions(rows) {
    var counts = {};
    var blankCount = 0;
    rows.forEach(function (r) {
      if (!r.country) { blankCount++; return; }
      var name = normalizeCountry(r.country);
      counts[name] = (counts[name] || 0) + 1;
    });
    var countries = Object.keys(counts).sort(function (a, b) {
      return a.localeCompare(b);
    });
    var html = '<option value="">All Countries</option>';
    if (blankCount) html += '<option value="' + COUNTRY_NONE + '">No Country Listed (' + blankCount + ")</option>";
    countries.forEach(function (c) {
      html += '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + " (" + counts[c] + ")</option>";
    });
    els.countryFilter.innerHTML = html;
  }

  els.countryFilter.addEventListener("change", function () {
    state.country = els.countryFilter.value;
    render();
  });

  els.clearFiltersBtn.addEventListener("click", function () {
    clearAllFilters();
    render();
  });

  els.mvgOnlyToggle.addEventListener("change", function () {
    state.mvgOnly = els.mvgOnlyToggle.checked;
    render();
  });

  function updateCategoryChipsActive() {
    Array.prototype.forEach.call(els.categoryFilters.querySelectorAll(".chip"), function (chip) {
      chip.classList.toggle("active", chip.getAttribute("data-category") === state.category);
    });
  }

  els.categoryFilters.addEventListener("click", function (e) {
    var chip = e.target.closest(".chip");
    if (!chip) return;
    state.category = chip.getAttribute("data-category") || "";
    updateCategoryChipsActive();
    render();
  });

  // Full category breakdown -- shown in the blank-results empty state, not
  // the header (see updateSubtitleStats below for that swap).
  function categoryBreakdownText(rows) {
    var counts = {};
    rows.forEach(function (r) {
      var c = r.category || "Uncategorized";
      counts[c] = (counts[c] || 0) + 1;
    });
    var parts = Object.keys(counts)
      .sort(function (a, b) { return counts[b] - counts[a]; })
      .map(function (c) { return counts[c] + " " + c + (counts[c] === 1 ? "" : "s"); });
    return rows.length + " entries — " + parts.join(", ");
  }

  function updateSubtitleStats(rows) {
    els.subtitleStats.textContent = rows.length + " videos — search below, or pick a filter or letter to start browsing.";
  }

  function computeRecentSet(rows) {
    var withNum = rows
      .map(function (r) { return { rowNum: r.rowNum, n: parseInt(r.rowNum, 10) }; })
      .filter(function (x) { return !isNaN(x.n); })
      .sort(function (a, b) { return b.n - a.n; });
    var set = {};
    withNum.slice(0, 8).forEach(function (x) { set[x.rowNum] = true; });
    return set;
  }

  // Shared factory for the arrow-paginated media strips (Latest Submissions,
  // Featured, Favorites, Playlists). opts.emptyMessage keeps the section
  // visible (with that message in place of cards) instead of hiding it when
  // there's no data -- for Favorites, now its own dedicated page rather
  // than a Home section that only shows up once you have favorites.
  // opts.showDescription adds a clamped description line per card
  // (Favorites/Playlists only, at the user's request -- Latest/Featured
  // stay as they were). opts.onRemove(rowNum) adds a small per-card ✕
  // button (top-right of the thumb) for one-click removal -- Playlists'
  // detail strip is the only caller today, so My Queue gets the same easy
  // removal YouTube's Watch Later has, but any strip can opt in.
  function createMediaStrip(sectionEl, opts) {
    opts = opts || {};
    var track = sectionEl.querySelector(".media-strip-track");
    var prev = sectionEl.querySelector(".media-strip-arrow:first-child");
    var next = sectionEl.querySelector(".media-strip-arrow:last-child");

    function updateArrows() {
      prev.disabled = track.scrollLeft <= 0;
      next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 1;
    }

    track.addEventListener("click", function (e) {
      if (handleThumbAddBtnClick(e)) return;
      var voteBtn = e.target.closest(".media-vote-btn");
      if (voteBtn) {
        voteForRowNum(voteBtn.getAttribute("data-vote-rownum"), voteBtn);
        return;
      }
      var removeBtn = e.target.closest(".media-strip-remove-btn");
      if (removeBtn) {
        if (opts.onRemove) opts.onRemove(removeBtn.getAttribute("data-row"));
        return;
      }
      var card = e.target.closest(".media-strip-card");
      if (!card) return;
      var row = findRowByNum(card.getAttribute("data-row"));
      if (row) openLightbox(row);
    });

    prev.addEventListener("click", function () {
      track.scrollBy({ left: -track.clientWidth, behavior: "smooth" });
    });
    next.addEventListener("click", function () {
      track.scrollBy({ left: track.clientWidth, behavior: "smooth" });
    });
    track.addEventListener("scroll", updateArrows);

    return {
      render: function (rows) {
        if (!rows.length && !opts.emptyMessage) {
          sectionEl.hidden = true;
          return;
        }
        track.innerHTML = !rows.length
          ? '<p class="media-strip-empty">' + escapeHtml(opts.emptyMessage) + "</p>"
          : rows.map(function (row) {
            var thumbAlt = escapeHtml((row.song || "Untitled") + (row.artist ? " — " + row.artist : ""));
            var thumb = videoThumbImgHtml(row, thumbAlt);
            var artistLine = row.artist || "";
            if (row.director) artistLine += (artistLine ? " · " : "") + "Dir. " + row.director;
            var descLine = opts.showDescription && row.description
              ? '<div class="media-strip-desc">' + escapeHtml(row.description) + "</div>"
              : "";
            var sponsoredBadge = row.sponsored
              ? '<span class="sponsored-badge">Sponsored</span>'
              : "";
            var voteBtn = opts.showVoteButton ? mediaVoteBtnHtml(row.rowNum, "media-vote-btn--overlay") : "";
            var removeBtn = opts.onRemove
              ? '<button type="button" class="media-strip-remove-btn" data-row="' + escapeHtml(row.rowNum) + '" title="Remove" aria-label="Remove from list">✕</button>'
              : "";
            return (
              '<div class="media-strip-card" data-row="' + escapeHtml(row.rowNum) + '">' +
                '<div class="media-strip-thumb">' + thumb + sponsoredBadge + voteBtn + removeBtn + thumbAddBtnHtml(row.rowNum) + "</div>" +
                '<div class="media-strip-song">' + escapeHtml(row.song || "(untitled)") + "</div>" +
                '<div class="media-strip-artist">' + escapeHtml(artistLine) + "</div>" +
                descLine +
              "</div>"
            );
          }).join("");
        sectionEl.hidden = false;
        updateArrows();
      }
    };
  }

  var latestStrip = createMediaStrip(els.latestStrip, { showVoteButton: true });
  var featuredStrip = createMediaStrip(els.featuredStrip);
  var favoritesStrip = createMediaStrip(els.favoritesStrip, {
    emptyMessage: "Nothing favorited yet — hit the ♡ on anything that hits different.",
    showDescription: true
  });

  // My Queue, as its own homepage section (see the HTML comment above
  // #myQueueStrip) -- hidden while empty, same one-click removal as the
  // Playlists detail view (both ultimately edit the same MY_QUEUE_ID
  // playlist entry, see ensureMyQueue()/loadPlaylistsForDisplay() near the
  // favorites data functions).
  var myQueuePool = [];
  var myQueueStrip = createMediaStrip(els.myQueueStrip, {
    onRemove: function (rowNum) {
      togglePlaylistEntry(MY_QUEUE_ID, rowNum);
      renderMyQueueStrip();
      refreshPlaylistUIAfterChange();
    }
  });

  function renderMyQueueStrip() {
    var queue = findPlaylist(MY_QUEUE_ID);
    myQueuePool = queue ? queue.rowNums.map(findRowByNum).filter(Boolean) : [];
    myQueueStrip.render(myQueuePool);
  }

  // Every homepage strip's title is a button that does the same thing as
  // its own Play All (see the els.*PlayAll/els.*TitleBtn pairs wired
  // together further down, near startTVMode()/openMyQueuePlayer()) --
  // none of them have a collapse feature.
  els.myQueueTitleBtn.addEventListener("click", openMyQueuePlayer);

  // Desktop-only: the gallery grid is capped to ~2 rows by default (see
  // styles.css) so it doesn't push everything else several scrolls down.
  // Not used on mobile, which keeps the horizontal scroll strip.
  function setupSeeMore(sectionEl, btn) {
    btn.addEventListener("click", function () {
      var expanded = sectionEl.classList.toggle("is-expanded");
      btn.textContent = expanded ? "See less ▴" : "See all ▾";
    });
  }

  setupSeeMore(els.latestStrip, els.latestSeeMoreBtn);
  setupSeeMore(els.featuredStrip, els.featuredSeeMoreBtn);
  setupSeeMore(els.favoritesStrip, els.favoritesSeeMoreBtn);

  var latestPool = [];
  // Every eligible row, newest first -- the weighted sample below only
  // picks LATEST_STRIP_COUNT of these for the initial render; "Load 50
  // more" (loadMoreLatest()) just keeps pulling further down this same
  // list, past whatever's already in latestPool.
  var latestEligibleSorted = [];
  // A pure top-N-by-rowNum cutoff meant Latest Submissions could go
  // wall-to-wall a single big bulk import until enough newer individual
  // submissions pushed it out -- same problem the word cloud has (see
  // cloud.js). Now: the top few slots are randomized among the truly newest
  // entries (so a reload doesn't always show the exact same order), and the
  // rest are drawn by real submission-age quota (1wk/2wk/3wk/4-6wk) with a
  // uniform shuffle within each bucket -- see ageBucketSample().
  function renderLatestStrip(rows) {
    var newestFirst = rows
      .filter(isEligibleLatestSubmission)
      .map(function (r) { return { row: r, n: parseInt(r.rowNum, 10) }; })
      .sort(function (a, b) { return b.n - a.n; })
      .map(function (x) { return x.row; });
    latestEligibleSorted = newestFirst;

    var topPool = newestFirst.slice(0, LATEST_TOP_POOL_SIZE);
    var topPicks = shuffle(topPool).slice(0, LATEST_TOP_RANDOM_COUNT);
    var topPicksSet = {};
    topPicks.forEach(function (r) { topPicksSet[r.rowNum] = true; });

    var candidates = newestFirst.filter(function (r) { return !topPicksSet[r.rowNum]; });
    var restPicks = ageBucketSample(candidates, LATEST_STRIP_COUNT - topPicks.length);

    // Selection was weighted-random; display order still reads newest-first
    // so it doesn't look shuffled at a glance.
    latestPool = topPicks.concat(restPicks).sort(function (a, b) {
      return parseInt(b.rowNum, 10) - parseInt(a.rowNum, 10);
    });
    latestStrip.render(latestPool);
    updateLatestLoadMoreBtn();
  }

  // Plain "next 50 newest, not already shown" -- doesn't re-apply the
  // age-bucket weighting above (that exists specifically to keep a single
  // bulk import from dominating the very first impression; once someone's
  // deliberately asking for more, a predictable newest-first continuation
  // is more useful than another weighted shuffle).
  function updateLatestLoadMoreBtn() {
    els.latestLoadMoreBtn.hidden = latestPool.length >= latestEligibleSorted.length;
  }

  function loadMoreLatest() {
    var shownSet = {};
    latestPool.forEach(function (r) { shownSet[r.rowNum] = true; });
    var more = latestEligibleSorted.filter(function (r) { return !shownSet[r.rowNum]; }).slice(0, LATEST_STRIP_COUNT);
    latestPool = latestPool.concat(more).sort(function (a, b) {
      return parseInt(b.rowNum, 10) - parseInt(a.rowNum, 10);
    });
    latestStrip.render(latestPool);
    updateLatestLoadMoreBtn();
  }

  els.latestLoadMoreBtn.addEventListener("click", loadMoreLatest);

  var featuredPool = [];
  function renderFeaturedStrip(rows) {
    if (state.hideFeatured) { els.featuredStrip.hidden = true; return; }
    featuredPool = shuffle(rows.filter(function (r) { return r.feature; }));
    featuredStrip.render(featuredPool);
  }

  // Most-recently-viewed first; entries are pushed by openLightbox(). Shown
  // in a vertical popup (recentModal) rather than a horizontal strip.
  var recentPool = [];
  function renderRecentList(rows) {
    recentPool = loadRecentlyViewed()
      .map(function (n) { return findRowByNum(n); })
      .filter(Boolean);

    if (!recentPool.length) {
      els.recentList.innerHTML = '<p class="recent-empty">Videos you open will show up here.</p>';
      return;
    }

    els.recentList.innerHTML = recentPool.map(function (row) {
      var thumbAlt = escapeHtml((row.song || "Untitled") + (row.artist ? " — " + row.artist : ""));
      var thumb = videoThumbImgHtml(row, thumbAlt);
      return (
        '<button type="button" class="recent-item" data-row="' + escapeHtml(row.rowNum) + '">' +
          '<div class="recent-item-thumb">' + thumb + "</div>" +
          '<div class="recent-item-info">' +
            '<div class="recent-item-song">' + escapeHtml(row.song || "(untitled)") + "</div>" +
            '<div class="recent-item-artist">' + escapeHtml(row.artist || "") + "</div>" +
          "</div>" +
        "</button>"
      );
    }).join("");
  }

  // Most-recently-favorited first.
  var favoritesPool = [];
  // Non-null while viewing someone else's shared favorites (via #favs-UID) --
  // guards renderFavoritesStrip against clobbering that view, since it's
  // still called from various local-favorite-changed spots regardless of
  // which favorites view is currently on screen.
  var sharedFavoritesUid = null;

  function renderFavoritesStrip(rows) {
    if (sharedFavoritesUid) return;
    var favIds = loadFavorites();
    favoritesPool = favIds
      .slice()
      .reverse()
      .map(function (n) { return findRowByNum(n); })
      .filter(Boolean);
    els.favoritesTitle.textContent = "Favorites";
    els.favoritesShareBtn.hidden = false;
    els.favoritesShareStatus.hidden = true;
    favoritesStrip.render(favoritesPool);
  }

  // ---- Playlists ---------------------------------------------------
  // Named lists of rowNums (see loadPlaylists()/createPlaylist() etc. near
  // the favorites data functions). My Queue gets its own fixed, always-
  // visible strip; every other playlist is a chip that opens the playlist
  // player directly (see openPlaylistPlayer() below) -- no separate
  // select-then-preview step.

  // Small clock icon marking My Queue in both its own section and the
  // add-to-playlist popover -- same plain-stroke-SVG convention as
  // ICON_TRASH etc. elsewhere.
  var ICON_QUEUE_CLOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.15em"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>';

  // My Queue's own fixed section above the chip rows (not a selectable
  // chip like the rest -- see #playlistsMyQueueSection). Same
  // createMediaStrip() shape/one-click-remove as the homepage's own My
  // Queue strip (renderMyQueueStrip()), just a separate DOM target/
  // instance since the two sections render independently.
  var playlistsMyQueueStrip = createMediaStrip(els.playlistsMyQueueSection, {
    onRemove: function (rowNum) {
      togglePlaylistEntry(MY_QUEUE_ID, rowNum);
      refreshPlaylistUIAfterChange();
    }
  });

  function renderPlaylistsMyQueue() {
    var queue = findPlaylist(MY_QUEUE_ID);
    var rows = queue ? queue.rowNums.map(findRowByNum).filter(Boolean) : [];
    els.playlistsMyQueueName.innerHTML = ICON_QUEUE_CLOCK + " " + escapeHtml(MY_QUEUE_NAME);
    playlistsMyQueueStrip.render(rows);
  }

  function playlistsChipListHtml(list) {
    return list.map(function (p) {
      return '<button type="button" class="playlists-chip" data-id="' + escapeHtml(p.id) + '">' +
        escapeHtml(p.name) + ' <span class="playlists-chip-count">' + p.rowNums.length + "</span></button>";
    }).join("");
  }

  function renderPlaylistsPage() {
    renderPlaylistsMyQueue();
    var groups = loadPlaylistsGroupedForDisplay();
    els.playlistsDefaultChipGroup.hidden = !groups.defaults.length;
    els.playlistsDefaultChips.innerHTML = playlistsChipListHtml(groups.defaults);
    els.playlistsCustomChipGroup.hidden = !groups.custom.length;
    els.playlistsCustomChips.innerHTML = playlistsChipListHtml(groups.custom);
    els.playlistsEmptyMsg.hidden = !!(groups.defaults.length + groups.custom.length);
    renderSidebarPlaylists();
  }

  // Desktop-only shortcut in the sidebar (#sidebarPlaylistsSection, below
  // Support!) -- the user's own (custom) playlists only, top 5 (newest
  // first, same order as the My Playlists chip row) with a "More" toggle
  // to reveal the rest in place. Re-rendered on every playlist mutation
  // via renderPlaylistsPage() above, so it never goes stale after
  // create/rename/delete/sync.
  var sidebarPlaylistsExpanded = false;
  var SIDEBAR_PLAYLIST_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';

  function renderSidebarPlaylists() {
    var custom = loadPlaylistsGroupedForDisplay().custom;
    els.sidebarPlaylistsSection.hidden = !custom.length;
    if (!custom.length) return;
    var visible = sidebarPlaylistsExpanded ? custom : custom.slice(0, 5);
    els.sidebarPlaylistsList.innerHTML = visible.map(function (p) {
      return '<button type="button" class="submit-link header-account-btn sidebar-playlist-item" data-id="' + escapeHtml(p.id) + '">' +
        '<span class="header-links-icon">' + SIDEBAR_PLAYLIST_ICON + "</span>" +
        '<span class="header-links-label">' + escapeHtml(p.name) + "</span>" +
        "</button>";
    }).join("");
    els.sidebarPlaylistsMoreBtn.hidden = custom.length <= 5;
    els.sidebarPlaylistsMoreBtn.querySelector(".header-links-label").textContent = sidebarPlaylistsExpanded ? "Less" : "More";
  }

  els.sidebarPlaylistsList.addEventListener("click", function (e) {
    var item = e.target.closest(".sidebar-playlist-item");
    if (!item) return;
    var playlist = findPlaylist(item.getAttribute("data-id"));
    if (playlist) openPlaylistPlayer(playlist);
  });

  els.sidebarPlaylistsMoreBtn.addEventListener("click", function () {
    sidebarPlaylistsExpanded = !sidebarPlaylistsExpanded;
    renderSidebarPlaylists();
  });

  els.sidebarPlaylistsBtn.addEventListener("click", function () {
    sharedFavoritesUid = null;
    renderPlaylistsPage();
    setDesktopView("playlists");
    setMobileView("playlists");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.sidebarThumbCheckBtn.addEventListener("click", function () {
    renderThumbCheckPage();
    setDesktopView("thumbcheck");
    setMobileView("thumbcheck");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.sidebarMembersBtn.addEventListener("click", function () {
    if (state.isAdmin) startMsgBoardModListeners(); // restricted/banned status, same live sets the message board panel uses
    renderMembersPage();
    setDesktopView("members");
    setMobileView("members");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.sidebarReportsBtn.addEventListener("click", function () {
    renderReportsPage();
    setDesktopView("reports");
    setMobileView("reports");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.sidebarActivityLogBtn.addEventListener("click", function () {
    renderActivityLogPage();
    setDesktopView("activitylog");
    setMobileView("activitylog");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  // Every chip opens the playlist player directly.
  els.playlistsChipRow.addEventListener("click", function (e) {
    var chip = e.target.closest(".playlists-chip");
    if (!chip) return;
    var playlist = findPlaylist(chip.getAttribute("data-id"));
    if (playlist) openPlaylistPlayer(playlist);
  });

  els.playlistsNewBtn.addEventListener("click", function () {
    var name = window.prompt("Playlist name:");
    if (name === null) return;
    createPlaylist(name, []);
    renderPlaylistsPage();
  });

  // My Queue's own fixed section's Play All AND its title (now a button,
  // see #playlistsMyQueueName in index.html) both open the player.
  function openMyQueuePlayer() {
    var playlist = findPlaylist(MY_QUEUE_ID);
    if (playlist) openPlaylistPlayer(playlist);
  }
  els.playlistsMyQueuePlayAll.addEventListener("click", openMyQueuePlayer);
  els.playlistsMyQueueName.addEventListener("click", openMyQueuePlayer);

  // ---- Playlist player -------------------------------------------------
  // A normal video lightbox (favorite/add-to-playlist/tags/credits/
  // description -- the same chrome openLightbox() uses, classes reused
  // directly for free styling) plus a playlist rail. Deliberately NOT TV
  // Mode (its armed/static/filter/channel machinery doesn't apply to
  // "play through a saved playlist in order") and deliberately NOT
  // openLightbox() itself (its permanent body-level PIP mini-player
  // doesn't make sense nested inside another already-open modal). Built
  // directly on createVideoPlayer() -- the same shared YT.Player/
  // Vimeo.Player wrapper TV Mode and the lightbox's own PIP player use.

  function playlistPlayerCurrentRow() {
    var pp = state.playlistPlayer;
    return pp.rows[pp.order[pp.index]];
  }

  // Same actions row as openLightbox() -- Edit/Delete/Cover art (admin
  // only), Add to playlist, Vote, Favorite, Copy link, Widen, Report an
  // issue -- rebuilt fresh per track since admin-ness and vote/favorite
  // state are per-row. No crop/4:3 button: that's TV Mode-only, the plain
  // lightbox this player mirrors never had one either.
  function playlistPlayerTitleActionsHtml(row) {
    var adminEditBtn = adminUiActive()
      ? '<button type="button" class="lightbox-admin-edit-btn" data-rownum="' + escapeHtml(row.rowNum) + '" title="Edit entry (admin)" aria-label="Edit entry">✎ Edit</button>'
      : "";
    var adminDeleteBtn = adminUiActive()
      ? '<button type="button" class="lightbox-admin-delete-btn" data-rownum="' + escapeHtml(row.rowNum) + '" data-label="' + escapeHtml((row.artist ? row.artist + " — " : "") + (row.song || "(untitled)")) + '" title="Delete entry (admin)" aria-label="Delete entry">' + ICON_TRASH + " Delete</button>"
      : "";
    var adminCoverBtn = adminUiActive()
      ? '<button type="button" class="lightbox-admin-cover-btn" data-rownum="' + escapeHtml(row.rowNum) + '" title="Download cover art (admin)" aria-label="Download cover art">⬇ Cover art</button>'
      : "";
    return adminEditBtn + adminDeleteBtn + adminCoverBtn +
      '<button type="button" class="lightbox-playlist-btn" data-rownum="' + escapeHtml(row.rowNum) + '" title="Add to playlist" aria-label="Add to playlist">+</button>' +
      lightboxVoteBtnHtml(row) +
      '<button type="button" class="lightbox-fav-btn' + (isFavorite(row.rowNum) ? " is-active" : "") + '" data-rownum="' + escapeHtml(row.rowNum) + '" title="Favorite" aria-label="Toggle favorite">' + (isFavorite(row.rowNum) ? "♥" : "♡") + "</button>" +
      shareButtonHtml(lightboxHash(row), (row.song || "Untitled") + (row.artist ? " — " + row.artist : "")) +
      '<button type="button" class="lightbox-widen-btn" title="Widen player" aria-label="Toggle player size">⤢</button>' +
      '<button type="button" class="lightbox-report-menu-btn" data-rownum="' + escapeHtml(row.rowNum) + '" data-report-url="' + escapeHtml(reportFormUrl(row)) + '" aria-haspopup="true" aria-expanded="false">Report an issue</button>';
  }

  function openPlaylistPlayer(playlist) {
    var rows = playlist.rowNums.map(findRowByNum).filter(function (r) { return r && hasVideo(r); });
    if (!rows.length) { alert("This playlist has no playable videos yet."); return; }
    closeLightbox();
    if (state.tv.active) { teardownTV(); els.videoBox.innerHTML = ""; moveVideoPairHome(); }
    var pp = state.playlistPlayer;
    pp.playlist = playlist;
    pp.rows = rows;
    pp.order = rows.map(function (r, i) { return i; });
    pp.shuffle = false;
    pp.large = false;
    els.playlistPlayerPanel.classList.remove("size-large");
    els.playlistPlayerShuffleBtn.setAttribute("aria-pressed", "false");
    els.playlistPlayerRailName.innerHTML = (playlist.id === MY_QUEUE_ID ? ICON_QUEUE_CLOCK + " " : "") + escapeHtml(playlist.name);
    // No id (an ephemeral, non-persisted selection -- see "Play Selected"
    // in the Search bulk-selection bar) can't be renamed/deleted any more
    // than My Queue can.
    var playlistIsFixed = !playlist.id || playlist.id === MY_QUEUE_ID;
    els.playlistPlayerRenameBtn.hidden = playlistIsFixed;
    els.playlistPlayerDeleteBtn.hidden = playlistIsFixed;
    els.playlistPlayerModal.hidden = false;
    lockBodyScroll();
    pushModalHistory();
    loadPlaylistPlayerTrack(0);
  }

  function closePlaylistPlayer() {
    if (els.playlistPlayerModal.hidden) return;
    var pp = state.playlistPlayer;
    if (pp.player && pp.player.destroy) { try { pp.player.destroy(); } catch (e) {} }
    pp.player = null;
    pp.playlist = null;
    pp.rows = [];
    pp.order = [];
    els.playlistPlayerModal.hidden = true;
    unlockBodyScroll();
  }

  function loadPlaylistPlayerTrack(orderIndex) {
    var pp = state.playlistPlayer;
    pp.index = orderIndex;
    var row = playlistPlayerCurrentRow();
    var ref = getRowVideoRef(row);

    if (pp.player && pp.player.destroy) { try { pp.player.destroy(); } catch (e) {} }
    pp.player = null;

    els.playlistPlayerTitle.textContent = row.song || "(untitled)";
    var sub = [];
    if (row.artist) sub.push(row.artist);
    els.playlistPlayerSubtitle.textContent = sub.join(" · ");
    var tagHtml = row.category ? '<span class="tag ' + categoryTagClass(row.category) + '">' + escapeHtml(row.category) + "</span>" : "";
    var genreTags = (row.genres || []).map(function (g) {
      return '<span class="tag tag-default">' + escapeHtml(g) + "</span>";
    }).join("");
    els.playlistPlayerTags.innerHTML = tagHtml + genreTags;
    els.playlistPlayerCredits.innerHTML = creditsHtml(row);
    els.playlistPlayerDesc.innerHTML = row.description
      ? escapeHtml(row.description)
      : '<span class="placeholder">No writeup yet.</span>';
    els.playlistPlayerTitleActions.innerHTML = playlistPlayerTitleActionsHtml(row);
    var widenBtn = els.playlistPlayerTitleActions.querySelector(".lightbox-widen-btn");
    if (widenBtn) {
      widenBtn.textContent = pp.large ? "⤡" : "⤢";
      widenBtn.title = pp.large ? "Shrink player" : "Widen player";
    }

    els.playlistPlayerPrevBtn.disabled = orderIndex <= 0;
    els.playlistPlayerNextBtn.disabled = orderIndex >= pp.order.length - 1;

    renderPlaylistPlayerRail();

    if (!ref) {
      els.playlistPlayerVideoFrame.innerHTML = '<div class="lightbox-video-empty">No video available for this entry.</div>';
      return;
    }
    els.playlistPlayerVideoFrame.innerHTML = '<div id="playlistPlayerTarget"></div>';
    var indexAtLoad = orderIndex;
    createVideoPlayer("playlistPlayerTarget", ref, {
      autoplay: true,
      controls: true,
      isStale: function () { return els.playlistPlayerModal.hidden || state.playlistPlayer.index !== indexAtLoad; },
      onEnded: function () { playlistPlayerNext(); },
      onError: function (code) {
        if (code !== YT_ERROR_NO_REFERRER) playlistPlayerNext(); // 153 would fail on every track -- leave YouTube's message up
      },
      onReady: function (player) { state.playlistPlayer.player = player; }
    });
  }

  function renderPlaylistPlayerRail() {
    var pp = state.playlistPlayer;
    els.playlistPlayerRailList.innerHTML = pp.order.map(function (rowIdx, orderIdx) {
      var row = pp.rows[rowIdx];
      var thumbUrl = getRowThumbUrl(row);
      var thumb = thumbUrl ? '<img class="playlist-player-rail-thumb" src="' + thumbUrl + '" alt="" loading="lazy">' : '<span class="playlist-player-rail-thumb"></span>';
      var artistLine = row.artist || "";
      if (row.director) artistLine += (artistLine ? " · " : "") + "Dir. " + row.director;
      return '<div class="playlist-player-rail-item' + (orderIdx === pp.index ? " is-current" : "") + '" data-order-index="' + orderIdx + '">' +
        thumb +
        '<span class="playlist-player-rail-info">' +
        '<span class="playlist-player-rail-song">' + escapeHtml(row.song || "(untitled)") + "</span>" +
        '<span class="playlist-player-rail-artist">' + escapeHtml(artistLine) + "</span>" +
        "</span>" +
        '<button type="button" class="playlist-player-rail-remove" data-rownum="' + escapeHtml(row.rowNum) + '" title="Remove from playlist" aria-label="Remove from playlist">✕</button>' +
        "</div>";
    }).join("");
  }

  function playlistPlayerPrev() {
    var pp = state.playlistPlayer;
    if (pp.index > 0) loadPlaylistPlayerTrack(pp.index - 1);
  }

  function playlistPlayerNext() {
    var pp = state.playlistPlayer;
    if (pp.index < pp.order.length - 1) loadPlaylistPlayerTrack(pp.index + 1);
  }

  els.playlistPlayerPrevBtn.addEventListener("click", playlistPlayerPrev);
  els.playlistPlayerNextBtn.addEventListener("click", playlistPlayerNext);

  // Reshuffles the REMAINING queue (everything after the current track)
  // rather than the whole thing, so toggling shuffle mid-playlist doesn't
  // replay anything already heard; toggling back off restores the
  // original (creation-order) sequence for everything not yet played.
  els.playlistPlayerShuffleBtn.addEventListener("click", function () {
    var pp = state.playlistPlayer;
    pp.shuffle = !pp.shuffle;
    els.playlistPlayerShuffleBtn.setAttribute("aria-pressed", pp.shuffle ? "true" : "false");
    var played = pp.order.slice(0, pp.index + 1);
    var remaining = pp.order.slice(pp.index + 1);
    if (pp.shuffle) {
      remaining = shuffle(remaining);
    } else {
      remaining = remaining.slice().sort(function (a, b) { return a - b; });
    }
    pp.order = played.concat(remaining);
    els.playlistPlayerNextBtn.disabled = pp.index >= pp.order.length - 1;
    renderPlaylistPlayerRail();
  });

  els.playlistPlayerRailList.addEventListener("click", function (e) {
    var removeBtn = e.target.closest(".playlist-player-rail-remove");
    if (removeBtn) {
      var pp = state.playlistPlayer;
      var rowNum = removeBtn.getAttribute("data-rownum");
      var wasCurrent = playlistPlayerCurrentRow().rowNum === rowNum;
      var currentRowNum = playlistPlayerCurrentRow().rowNum;
      togglePlaylistEntry(pp.playlist.id, rowNum);
      refreshPlaylistUIAfterChange();
      var removedRowIdx = pp.rows.findIndex(function (r) { return r.rowNum === rowNum; });
      pp.rows.splice(removedRowIdx, 1);
      pp.order = pp.order.filter(function (i) { return i !== removedRowIdx; }).map(function (i) { return i > removedRowIdx ? i - 1 : i; });
      if (!pp.rows.length) { closePlaylistPlayer(); return; }
      // Removing a track earlier in the order than the one currently
      // playing must not silently skip ahead -- re-find the still-playing
      // track's new position instead of just clamping the raw index.
      // Removing the currently-playing track itself advances to whatever
      // now sits at that same order position (its natural "next").
      var newIndex = wasCurrent
        ? Math.min(pp.index, pp.order.length - 1)
        : pp.order.findIndex(function (rowIdx) { return pp.rows[rowIdx].rowNum === currentRowNum; });
      loadPlaylistPlayerTrack(newIndex);
      return;
    }
    var item = e.target.closest(".playlist-player-rail-item");
    if (!item) return;
    loadPlaylistPlayerTrack(parseInt(item.getAttribute("data-order-index"), 10));
  });

  els.playlistPlayerRenameBtn.addEventListener("click", function () {
    var playlist = state.playlistPlayer.playlist;
    if (!playlist) return;
    var name = window.prompt("Rename playlist:", playlist.name);
    if (name === null) return;
    renamePlaylist(playlist.id, name);
    playlist.name = name;
    els.playlistPlayerRailName.textContent = name;
    renderPlaylistsPage();
  });

  els.playlistPlayerDeleteBtn.addEventListener("click", function () {
    var playlist = state.playlistPlayer.playlist;
    if (!playlist) return;
    if (!window.confirm('Delete "' + playlist.name + '"? This can\'t be undone.')) return;
    deletePlaylist(playlist.id);
    closePlaylistPlayer();
    renderPlaylistsPage();
  });

  // Mirrors the relevant subset of els.lightbox's own delegated click
  // handler (widen/report/admin edit-delete-cover/favorite/share/vote/
  // add-to-playlist) -- same classes, same global functions, just scoped
  // to this modal instead. Not literally shared with els.lightbox's
  // handler since widen here needs its own size state (state.playlistPlayer
  // .large / #playlistPlayerPanel, independent of the plain lightbox's
  // state.lightboxSize / els.lightboxPanel), and crop doesn't apply here.
  els.playlistPlayerModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) { dismissTopModal(); return; }
    if (e.target.closest(".lightbox-widen-btn")) {
      var pp = state.playlistPlayer;
      pp.large = !pp.large;
      els.playlistPlayerPanel.classList.toggle("size-large", pp.large);
      var widenBtn = els.playlistPlayerModal.querySelector(".lightbox-widen-btn");
      if (widenBtn) {
        widenBtn.textContent = pp.large ? "⤡" : "⤢";
        widenBtn.title = pp.large ? "Shrink player" : "Widen player";
      }
      return;
    }
    var reportMenuBtn = e.target.closest(".lightbox-report-menu-btn");
    if (reportMenuBtn) {
      e.stopPropagation();
      toggleLightboxReportMenu(reportMenuBtn);
      return;
    }
    var adminEditBtn = e.target.closest(".lightbox-admin-edit-btn");
    if (adminEditBtn) {
      openAdminEditForRow(adminEditBtn.getAttribute("data-rownum"));
      return;
    }
    var adminDeleteBtn = e.target.closest(".lightbox-admin-delete-btn");
    if (adminDeleteBtn) {
      deleteRowFromLightbox(adminDeleteBtn.getAttribute("data-rownum"), adminDeleteBtn.getAttribute("data-label"));
      return;
    }
    var adminCoverBtn = e.target.closest(".lightbox-admin-cover-btn");
    if (adminCoverBtn) {
      var coverRow = findRowByNum(adminCoverBtn.getAttribute("data-rownum"));
      if (coverRow) downloadCoverArt(coverRow, adminCoverBtn);
      return;
    }
    var favBtn = e.target.closest(".lightbox-fav-btn");
    if (favBtn) {
      var nowFavorite = toggleFavorite(favBtn.getAttribute("data-rownum"));
      favBtn.classList.toggle("is-active", nowFavorite);
      favBtn.textContent = nowFavorite ? "♥" : "♡";
      renderFavoritesStrip(state.rows);
      return;
    }
    var shareBtn = e.target.closest(".lightbox-share-btn");
    if (shareBtn) { handleShareButtonClick(shareBtn); return; }
    var voteBtn = e.target.closest(".lightbox-vote-btn");
    if (voteBtn) { voteForRowNum(voteBtn.getAttribute("data-rownum"), voteBtn); return; }
    var playlistBtn = e.target.closest(".lightbox-playlist-btn");
    if (playlistBtn) { openAddToPlaylistPopover(playlistBtn.getAttribute("data-rownum"), playlistBtn); return; }
  });

  // "Save as Playlist" on Search -- snapshots the currently-matching rows
  // into a new playlist at save time (a fixed list, not a live/re-run
  // search) so it behaves consistently with the "add a single video"
  // method elsewhere: a playlist is always just a plain list of rowNums.
  els.savePlaylistBtn.addEventListener("click", function () {
    var matches = state.rows.filter(matchesFilters);
    if (!matches.length) {
      alert("No results to save -- adjust your search or filters first.");
      return;
    }
    var name = window.prompt("Save these " + matches.length + " results as a playlist named:");
    if (name === null) return;
    createPlaylist(name, matches.map(function (r) { return r.rowNum; }));
    renderPlaylistsPage();
  });

  // ---- Add-to-playlist popover ---------------------------------------
  // One shared instance, repositioned/repurposed per trigger (the
  // lightbox's + button, TV Mode's + button) rather than building a new
  // popover per video.
  var addPlaylistRowNum = null;
  // Set (not null) while the popover is open in bulk mode -- see
  // openAddToPlaylistPopoverBulk(), triggered by the Search Selection
  // bar's "Add to Playlist" action. Mutually exclusive with
  // addPlaylistRowNum; whichever open*() call ran last owns the popover.
  var addPlaylistBulkRowNums = null;

  function renderAddPlaylistList() {
    var list = loadPlaylistsForDisplay();
    if (!list.length) {
      els.addPlaylistList.innerHTML = '<p class="add-playlist-empty">No playlists yet -- create one below.</p>';
      return;
    }
    els.addPlaylistList.innerHTML = list.map(function (p) {
      // Bulk mode: checkmark only when EVERY selected row is already in
      // this playlist -- a partial match has no single "in it or not"
      // answer, so it reads as unchecked rather than guessing.
      var inIt = addPlaylistBulkRowNums
        ? addPlaylistBulkRowNums.every(function (n) { return p.rowNums.indexOf(n) !== -1; })
        : p.rowNums.indexOf(addPlaylistRowNum) !== -1;
      var isQueue = p.id === MY_QUEUE_ID;
      var nameHtml = (isQueue ? ICON_QUEUE_CLOCK + " " : "") + escapeHtml(p.name);
      return '<button type="button" class="add-playlist-item' + (inIt ? " is-in" : "") + '" data-id="' + escapeHtml(p.id) + '">' +
        '<span class="add-playlist-item-check">' + (inIt ? "✓" : "") + '</span>' +
        '<span class="add-playlist-item-name">' + nameHtml + '</span>' +
        '<span class="add-playlist-item-count">' + p.rowNums.length + "</span>" +
        "</button>";
    }).join("");
  }

  // Quick "+" add-to-playlist button on every video thumbnail across the
  // site (media strips, Maui's Picks, Discover, Viewer's Choice, the main
  // grid/search results) -- same popover as the lightbox/TV Mode's own +
  // button, just triggered straight from the card instead of having to
  // open the video first. Deliberately NOT added to the Recently Viewed
  // strip or the lightbox's own "Related" row -- both wrap each thumbnail
  // in a real <button> already, and nesting a button inside a button is
  // invalid HTML (and would fire both click handlers at once).
  function thumbAddBtnHtml(rowNum) {
    return '<button type="button" class="thumb-add-btn" data-add-rownum="' + escapeHtml(rowNum) + '" title="Add to playlist" aria-label="Add to playlist">+</button>';
  }

  // Search-results-only bulk-select checkbox -- see renderEntry() (the
  // only call site; NOT added to thumbAddBtnHtml()'s other homes in media
  // strips/TV Mode/etc.). A real <input type="checkbox"> rather than a
  // button, for native checked-state/keyboard support. Bottom-right,
  // opposite corner from .thumb-add-btn, same low-opacity-at-rest styling
  // (see styles.css).
  function thumbSelectCheckboxHtml(rowNum) {
    return '<input type="checkbox" class="thumb-select-checkbox" data-select-rownum="' + escapeHtml(rowNum) + '" aria-label="Select"' +
      (state.searchSelection.has(rowNum) ? " checked" : "") + ">";
  }

  // Call at the top of any card container's delegated click handler --
  // returns true (caller should return early) if the click was this button,
  // false otherwise. Centralizes the one line of actual logic so every
  // container's handler only needs a single `if (handleThumbAddBtnClick(e))
  // return;` instead of repeating openAddToPlaylistPopover()'s call.
  function handleThumbAddBtnClick(e) {
    var btn = e.target.closest(".thumb-add-btn");
    if (!btn) return false;
    openAddToPlaylistPopover(btn.getAttribute("data-add-rownum"), btn);
    return true;
  }

  function openAddToPlaylistPopover(rowNum, anchorEl) {
    addPlaylistRowNum = rowNum;
    addPlaylistBulkRowNums = null;
    renderAddPlaylistList();
    els.addPlaylistNewName.value = "";
    els.addPlaylistPopover.hidden = false;
    var rect = anchorEl.getBoundingClientRect();
    var popW = 260;
    var left = Math.min(rect.left, window.innerWidth - popW - 8);
    els.addPlaylistPopover.style.top = (rect.bottom + 8) + "px";
    els.addPlaylistPopover.style.left = Math.max(8, left) + "px";
  }

  // Bulk variant for the Search Selection bar's "Add to Playlist" action --
  // same popover shell, but every add below only ever ADDS rows (never
  // toggles one back out), since a mixed "some already in" selection has
  // no sensible single toggle direction.
  function openAddToPlaylistPopoverBulk(rowNums, anchorEl) {
    addPlaylistRowNum = null;
    addPlaylistBulkRowNums = rowNums;
    renderAddPlaylistList();
    els.addPlaylistNewName.value = "";
    els.addPlaylistPopover.hidden = false;
    var rect = anchorEl.getBoundingClientRect();
    var popW = 260;
    var left = Math.min(rect.left, window.innerWidth - popW - 8);
    els.addPlaylistPopover.style.top = (rect.bottom + 8) + "px";
    els.addPlaylistPopover.style.left = Math.max(8, left) + "px";
  }

  function closeAddToPlaylistPopover() {
    els.addPlaylistPopover.hidden = true;
    addPlaylistRowNum = null;
    addPlaylistBulkRowNums = null;
  }

  // Re-renders whichever playlist-driven UI is currently visible after an
  // add/remove/create so counts stay in sync without needing to close the
  // popover first.
  function refreshPlaylistUIAfterChange() {
    renderPlaylistsPage();
    renderTVCustomPane();
    renderMyQueueStrip();
  }

  els.addPlaylistList.addEventListener("click", function (e) {
    var item = e.target.closest(".add-playlist-item");
    if (!item) return;
    if (addPlaylistBulkRowNums) {
      bulkAddRowsToPlaylist(item.getAttribute("data-id"), addPlaylistBulkRowNums);
    } else {
      if (!addPlaylistRowNum) return;
      togglePlaylistEntry(item.getAttribute("data-id"), addPlaylistRowNum);
    }
    renderAddPlaylistList();
    refreshPlaylistUIAfterChange();
  });

  els.addPlaylistCreateBtn.addEventListener("click", function () {
    var name = els.addPlaylistNewName.value.trim();
    if (!name) return;
    if (addPlaylistBulkRowNums) {
      createPlaylist(name, addPlaylistBulkRowNums);
    } else {
      if (!addPlaylistRowNum) return;
      createPlaylist(name, [addPlaylistRowNum]);
    }
    els.addPlaylistNewName.value = "";
    renderAddPlaylistList();
    refreshPlaylistUIAfterChange();
  });

  els.addPlaylistClose.addEventListener("click", closeAddToPlaylistPopover);

  document.addEventListener("click", function (e) {
    if (els.addPlaylistPopover.hidden) return;
    // Use composedPath() (fixed at dispatch time) rather than e.target.closest()
    // -- the list's own click handler re-renders .add-playlist-item nodes
    // (toggle -> renderAddPlaylistList()) before this bubbles to document,
    // which would detach e.target and make closest() miss the popover.
    var path = e.composedPath ? e.composedPath() : [e.target];
    var insideTrigger = path.some(function (node) {
      return node.nodeType === 1 && (
        node.id === "addPlaylistPopover" ||
        node.classList.contains("lightbox-playlist-btn") ||
        node.classList.contains("thumb-add-btn") ||
        node.id === "tvPlaylistBtn" ||
        node.id === "searchSelectionAddPlaylistBtn"
      );
    });
    if (insideTrigger) return;
    closeAddToPlaylistPopover();
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !els.addPlaylistPopover.hidden) closeAddToPlaylistPopover();
  });

  els.tvPlaylistBtn.addEventListener("click", function () {
    var row = state.tv.queue[state.tv.index];
    if (row) openAddToPlaylistPopover(row.rowNum, els.tvPlaylistBtn);
  });

  // ---- Profiles: public musician/director/production directory ---------
  // A draft/first-pass feature: a public directory (profiles/{uid} in
  // Firestore, public-read/owner-write -- see firestore.rules) of short
  // profiles with one embedded YouTube reel each, so musicians and
  // productions can find each other's work. Deliberately minimal for now --
  // no matching/messaging, just browse + a "request to collaborate" style
  // link is left for a later pass.
  var PROFILE_ROLE_LABELS = { musician: "Musician / artist", director: "Director", production: "Production / studio" };
  var profilesCache = [];
  var pendingPhotoBlob = null;
  var pendingPhotoPreviewUrl = null;

  // Verified status lives in its own tiny world-readable collection
  // (verifiedProfiles/{uid}, doc presence = verified) rather than a field
  // on the profile doc itself -- same existence-check pattern as
  // mutedUsers/bannedUsers, and it means approving a request never needs
  // write access to someone ELSE's profiles/{uid} doc (which the owner-only
  // write rule there deliberately doesn't grant, even to admins).
  var verifiedProfileUids = {};

  function loadVerifiedProfiles() {
    return db.collection("verifiedProfiles").get().then(function (snap) {
      verifiedProfileUids = {};
      snap.forEach(function (doc) { verifiedProfileUids[doc.id] = true; });
    }).catch(function (err) {
      console.error("Loading verified profiles failed:", err);
    });
  }

  function verifiedBadgeHtml(uid) {
    return verifiedProfileUids[uid]
      ? ' <span class="verified-badge" title="Verified — confirmed by an admin">✓</span>'
      : "";
  }

  function renderProfileCard(profile) {
    var roleLabel = PROFILE_ROLE_LABELS[profile.role] || profile.role || "";
    var initial = (profile.displayName || "?").trim().slice(0, 1).toUpperCase();
    var photoHtml = profile.photoURL
      ? '<img src="' + escapeHtml(profile.photoURL) + '" alt="" loading="lazy">'
      : escapeHtml(initial);
    // Small overlapping badge (Facebook-style online-dot position) marking
    // whether this profile has a reel -- the one thing worth flagging at a
    // glance in the compact mobile list view (see .profile-card-reel-badge
    // and the mobile @media override in styles.css).
    var reelBadge = profile.youtubeUrl
      ? '<span class="profile-card-reel-badge" title="Has a reel">▶</span>'
      : "";
    return '<button type="button" class="profile-card" data-uid="' + escapeHtml(profile.uid) + '">' +
      '<div class="profile-card-photo">' + photoHtml + reelBadge + "</div>" +
      '<div class="profile-card-info">' +
      '<div class="profile-card-name">' + escapeHtml(profile.displayName || "Untitled") + verifiedBadgeHtml(profile.uid) + "</div>" +
      '<div class="profile-card-role">' + escapeHtml(roleLabel) + "</div>" +
      (profile.locationLabel ? '<div class="profile-card-location">' + ICON_PIN + ' ' + escapeHtml(profile.locationLabel) + "</div>" : "") +
      (profile.bio ? '<p class="profile-card-bio">' + escapeHtml(profile.bio) + "</p>" : "") +
      "</div>" +
      "</button>";
  }

  function renderProfilesGrid(profiles) {
    els.profilesGrid.innerHTML = profiles.map(renderProfileCard).join("");
    els.profilesEmptyMsg.hidden = !!profiles.length;
    // "No profiles yet" only makes sense when the directory is genuinely
    // empty -- a filter/search that matches nothing needs its own message
    // so it doesn't read as "nobody has ever made a profile."
    els.profilesEmptyMsg.textContent = profilesCache.length
      ? "No profiles match your search/filter."
      : "No profiles yet — be the first to create one.";
  }

  var profilesSearchDebounce = null;
  function applyProfilesFilter() {
    var role = els.profilesRoleFilter.value;
    var q = els.profilesSearchInput.value.trim().toLowerCase();
    var filtered = profilesCache.filter(function (p) {
      if (role && p.role !== role) return false;
      if (!q) return true;
      var haystack = ((p.displayName || "") + " " + (p.bio || "") + " " + (p.locationLabel || "")).toLowerCase();
      return haystack.indexOf(q) !== -1;
    });
    renderProfilesGrid(filtered);
  }

  function loadAllProfiles() {
    // Members-only directory -- profiles/{uid} now requires request.auth !=
    // null to read (see firestore.rules), so don't even try while signed
    // out; updateProfilesAuthUI() already hides the grid in that case.
    if (!currentUser) return Promise.resolve();
    return Promise.all([db.collection("profiles").get(), loadVerifiedProfiles()]).then(function (results) {
      var snap = results[0];
      var profiles = snap.docs.map(function (doc) {
        var d = doc.data();
        d.uid = doc.id;
        return d;
      });
      profiles.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
      profilesCache = profiles;
      applyProfilesFilter();
    }).catch(function (err) {
      console.error("Loading profiles failed:", err);
      els.profilesGrid.innerHTML = "";
      els.profilesEmptyMsg.hidden = false;
    });
  }

  els.profilesRoleFilter.addEventListener("change", applyProfilesFilter);
  els.profilesSearchInput.addEventListener("input", function () {
    clearTimeout(profilesSearchDebounce);
    profilesSearchDebounce = setTimeout(applyProfilesFilter, 150);
  });

  function updateProfilesAuthUI() {
    els.profilesEditBtn.hidden = !currentUser;
    els.profilesSigninNote.hidden = !!currentUser;
    // Members-only directory -- browsing itself is gated behind sign-in
    // now (firestore.rules requires request.auth != null to read), not
    // just creating a profile.
    els.profilesGrid.hidden = !currentUser;
    els.profilesFilters.hidden = !currentUser;
    if (!currentUser) els.profilesEmptyMsg.hidden = true;
  }

  function showProfilesBrowse() {
    els.profilesBrowse.hidden = false;
    els.profileEditor.hidden = true;
    els.profileRequestsView.hidden = true;
  }

  function showProfileEditorView() {
    els.profilesBrowse.hidden = true;
    els.profileEditor.hidden = false;
    els.profileRequestsView.hidden = true;
  }

  function showProfileRequestsView() {
    els.profilesBrowse.hidden = true;
    els.profileEditor.hidden = true;
    els.profileRequestsView.hidden = false;
  }

  function resetProfilePhotoPick() {
    if (pendingPhotoPreviewUrl) URL.revokeObjectURL(pendingPhotoPreviewUrl);
    pendingPhotoBlob = null;
    pendingPhotoPreviewUrl = null;
    els.profilePhotoInput.value = "";
  }

  // Downscales to at most 400px on the long edge before upload -- keeps
  // storage/bandwidth cheap without needing a server-side image pipeline
  // (matches the "keep it cheap" approach the snapshot gzip already takes).
  function resizeImageFile(file, maxSide) {
    maxSide = maxSide || 400;
    return new Promise(function (resolve, reject) {
      var img = new Image();
      var url = URL.createObjectURL(file);
      img.onload = function () {
        URL.revokeObjectURL(url);
        var scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        var w = Math.round(img.width * scale);
        var h = Math.round(img.height * scale);
        var canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        canvas.toBlob(function (blob) {
          if (blob) resolve(blob); else reject(new Error("Image encode failed"));
        }, "image/jpeg", 0.85);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("Image load failed"));
      };
      img.src = url;
    });
  }

  // ---- Location pinning (captured now, matchmaking uses it later) ------
  // Leaflet + OpenStreetMap tiles -- no API key/billing account needed,
  // unlike Google Maps, which matters for a hobby project already avoiding
  // paid dependencies elsewhere (see the AdSense-only monetization so far).
  var profileLocationMapInstance = null;
  var profileLocationMarker = null;
  var pendingLocation = null;
  var pendingLocationLabel = "";

  function setProfileLocationLabel(text) {
    pendingLocationLabel = text || "";
    els.profileLocationLabel.textContent = pendingLocationLabel;
  }

  // Best-effort only -- Nominatim's free reverse-geocoding endpoint, no key
  // required for reasonable browser-referer traffic. Falls back to plain
  // coordinates (still fully usable for matchmaking later) if it fails.
  function reverseGeocode(lat, lng) {
    setProfileLocationLabel(lat.toFixed(3) + ", " + lng.toFixed(3));
    fetch("https://nominatim.openstreetmap.org/reverse?format=json&lat=" + lat + "&lon=" + lng + "&zoom=10")
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (pendingLocation && pendingLocation.lat === lat && pendingLocation.lng === lng && data && data.address) {
          var a = data.address;
          var place = a.city || a.town || a.village || a.county || "";
          var label = [place, a.country].filter(Boolean).join(", ");
          if (label) setProfileLocationLabel(label);
        }
      })
      .catch(function () {});
  }

  function setProfileLocationMarker(lat, lng, pan) {
    pendingLocation = { lat: lat, lng: lng };
    if (profileLocationMarker) {
      profileLocationMarker.setLatLng([lat, lng]);
    } else {
      profileLocationMarker = L.marker([lat, lng]).addTo(profileLocationMapInstance);
    }
    if (pan) profileLocationMapInstance.setView([lat, lng], 9);
    els.profileClearLocationBtn.hidden = false;
    reverseGeocode(lat, lng);
  }

  function clearProfileLocation() {
    pendingLocation = null;
    setProfileLocationLabel("");
    els.profileClearLocationBtn.hidden = true;
    if (profileLocationMarker) {
      profileLocationMapInstance.removeLayer(profileLocationMarker);
      profileLocationMarker = null;
    }
  }

  // Created once and reused -- Leaflet throws if you re-init a map on a
  // container that already has one. Must run after the editor is actually
  // visible (invalidateSize() fixes up tile sizing for a container that
  // was 0x0 while hidden).
  function ensureProfileLocationMap() {
    if (profileLocationMapInstance) {
      profileLocationMapInstance.invalidateSize();
      return;
    }
    profileLocationMapInstance = L.map(els.profileLocationMap, { worldCopyJump: true }).setView([20, 0], 2);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "© OpenStreetMap contributors",
      maxZoom: 18
    }).addTo(profileLocationMapInstance);
    profileLocationMapInstance.on("click", function (e) {
      setProfileLocationMarker(e.latlng.lat, e.latlng.lng, false);
    });
    setTimeout(function () { profileLocationMapInstance.invalidateSize(); }, 0);
  }

  els.profileClearLocationBtn.addEventListener("click", clearProfileLocation);

  function openProfileEditorForm() {
    if (!currentUser) return;
    resetProfilePhotoPick();
    els.profilePhotoPreview.hidden = true;
    els.profileEditorStatus.hidden = true;
    els.profileNameInput.value = "";
    els.profileRoleInput.value = "musician";
    els.profileBioInput.value = "";
    els.profileReelInput.value = "";
    els.profileDeleteBtn.hidden = true;
    els.profileEditorIntro.hidden = true;
    clearProfileLocation();
    showProfileEditorView();
    ensureProfileLocationMap();
    db.collection("profiles").doc(currentUser.uid).get().then(function (doc) {
      if (!doc.exists) {
        els.profileEditorIntro.hidden = false;
        return;
      }
      var d = doc.data();
      els.profileNameInput.value = d.displayName || "";
      els.profileRoleInput.value = d.role || "musician";
      els.profileBioInput.value = d.bio || "";
      els.profileReelInput.value = d.youtubeUrl || "";
      if (d.photoURL) {
        els.profilePhotoPreview.src = d.photoURL;
        els.profilePhotoPreview.hidden = false;
      }
      if (d.location) {
        setProfileLocationMarker(d.location.lat, d.location.lng, true);
        if (d.locationLabel) setProfileLocationLabel(d.locationLabel);
      }
      els.profileDeleteBtn.hidden = false;
    });
  }

  els.sidebarProfilesBtn.addEventListener("click", function () {
    sharedFavoritesUid = null;
    showProfilesBrowse();
    updateProfilesAuthUI();
    loadAllProfiles();
    // Refreshes the Requests badge count so it's already accurate before
    // the Requests tab is ever clicked, not just after.
    if (currentUser) loadCollabRequests();
    setDesktopView("profiles");
    setMobileView("profiles");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  // ---- Watch / Connect nav-mode switch -----------------------------
  // Two audiences share this sidebar: casual viewers (Home/TV/Favorites/
  // Playlists/Submit/Recently Viewed) and industry members using Profiles
  // (and whatever the matchmaking system adds later). Rather than a real
  // account-type field -- more onboarding friction, and locks people into
  // one lane -- this is just a display filter over the same nav: anyone can
  // flip it anytime, nothing is actually gated. Items opt in via
  // data-nav-mode="watch"/"connect" in index.html; untagged items (Discord,
  // Settings, sign-in, etc.) stay visible in both modes.
  //
  // Deliberately NOT persisted across page loads (no localStorage) --  the
  // page's own default view is always Home/Watch on a fresh load regardless
  // of what was last selected, so persisting the switch separately let it
  // drift out of sync with what's actually on screen (switch shows
  // "Connect" from a past visit, page shows Watch's Home content). Starting
  // both from the same fixed default keeps them honest.
  function applyNavMode() {
    els.headerLinks.classList.toggle("nav-mode-connect", state.navMode === "connect");
    els.navModeWatchBtn.classList.toggle("is-active", state.navMode === "watch");
    els.navModeWatchBtn.setAttribute("aria-pressed", state.navMode === "watch" ? "true" : "false");
    els.navModeConnectBtn.classList.toggle("is-active", state.navMode === "connect");
    els.navModeConnectBtn.setAttribute("aria-pressed", state.navMode === "connect" ? "true" : "false");
  }

  applyNavMode();

  els.navModeWatchBtn.addEventListener("click", function () {
    state.navMode = "watch";
    applyNavMode();
    setDesktopView("home");
    setMobileView("home");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.navModeConnectBtn.addEventListener("click", function () {
    state.navMode = "connect";
    applyNavMode();
    els.sidebarProfilesBtn.click();
  });

  els.profilesEditBtn.addEventListener("click", openProfileEditorForm);
  els.profileEditorBackBtn.addEventListener("click", showProfilesBrowse);

  els.profilesGrid.addEventListener("click", function (e) {
    var card = e.target.closest(".profile-card");
    if (!card) return;
    var uid = card.getAttribute("data-uid");
    var profile = profilesCache.filter(function (p) { return p.uid === uid; })[0];
    if (profile) openProfileLightbox(profile);
  });

  els.profilePhotoInput.addEventListener("change", function () {
    var file = els.profilePhotoInput.files[0];
    if (!file) return;
    resizeImageFile(file).then(function (blob) {
      pendingPhotoBlob = blob;
      if (pendingPhotoPreviewUrl) URL.revokeObjectURL(pendingPhotoPreviewUrl);
      pendingPhotoPreviewUrl = URL.createObjectURL(blob);
      els.profilePhotoPreview.src = pendingPhotoPreviewUrl;
      els.profilePhotoPreview.hidden = false;
    }).catch(function (err) {
      console.error("Photo resize failed:", err);
      els.profileEditorStatus.textContent = "Couldn't read that image -- try a different file.";
      els.profileEditorStatus.className = "profile-editor-status is-error";
      els.profileEditorStatus.hidden = false;
    });
  });

  els.profileEditor.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!currentUser) return;
    var name = els.profileNameInput.value.trim();
    if (!name) return;
    els.profileSaveBtn.disabled = true;
    els.profileEditorStatus.hidden = true;

    var uploadPromise = pendingPhotoBlob
      ? firebase.storage().ref("profile-photos/" + currentUser.uid).put(pendingPhotoBlob, { contentType: "image/jpeg" })
          .then(function (snap) { return snap.ref.getDownloadURL(); })
      : Promise.resolve(els.profilePhotoPreview.hidden ? "" : els.profilePhotoPreview.src);

    uploadPromise.then(function (photoURL) {
      var profileData = {
        displayName: name,
        role: els.profileRoleInput.value,
        bio: els.profileBioInput.value.trim(),
        youtubeUrl: els.profileReelInput.value.trim(),
        photoURL: photoURL || "",
        updatedAt: Date.now()
      };
      // .set() without merge replaces the whole doc, so simply omitting
      // these keys when there's no pin is enough to clear a previously
      // saved location (see clearProfileLocation()).
      if (pendingLocation) {
        profileData.location = pendingLocation;
        profileData.locationLabel = pendingLocationLabel;
      }
      return db.collection("profiles").doc(currentUser.uid).set(profileData);
    }).then(function () {
      resetProfilePhotoPick();
      showProfilesBrowse();
      loadAllProfiles();
      openProfileThanksModal();
    }).catch(function (err) {
      console.error("Saving profile failed:", err);
      els.profileEditorStatus.textContent = "Something went wrong -- please try again.";
      els.profileEditorStatus.className = "profile-editor-status is-error";
      els.profileEditorStatus.hidden = false;
    }).finally(function () {
      els.profileSaveBtn.disabled = false;
    });
  });

  els.profileDeleteBtn.addEventListener("click", function () {
    if (!currentUser) return;
    if (!window.confirm("Delete your profile? This can't be undone.")) return;
    db.collection("profiles").doc(currentUser.uid).delete().then(function () {
      resetProfilePhotoPick();
      showProfilesBrowse();
      loadAllProfiles();
    }).catch(function (err) {
      console.error("Deleting profile failed:", err);
    });
  });

  // Reuses the entry-lightbox shell (els.lightbox/els.lightboxContent) rather
  // than building a second modal -- see CLAUDE.md's modal pattern note. Only
  // renders Widen/Crop (no fav/playlist/admin buttons, which are row-only
  // concepts a profile doesn't have).
  var profileLightboxMapInstance = null;

  function destroyProfileLightboxMap() {
    if (profileLightboxMapInstance) {
      profileLightboxMapInstance.remove();
      profileLightboxMapInstance = null;
    }
  }

  function openProfileLightbox(profile) {
    if (state.tv.active) { teardownTV(); els.videoBox.innerHTML = ""; moveVideoPairHome(); }
    destroyLightboxPlayer();
    // A video PIP floating from an earlier lightbox would otherwise be
    // orphaned here -- state.lightboxPlayer (shared with this profile's own
    // reel below) is about to point somewhere else, losing any way to
    // control or close it.
    destroyLightboxVideoFrame();
    destroyProfileLightboxMap();
    els.spotlightSidebar.classList.add("is-hidden-for-lightbox");
    state.lightboxRowNum = null;
    state.lightboxProfileUid = profile.uid;
    document.title = (profile.displayName || "Profile") + " | MVG Library";

    var id = extractYouTubeId(profile.youtubeUrl);
    var videoHtml = id
      ? '<div class="lightbox-video-frame" id="lightboxVideoFrame"><div id="lightboxPlayerTarget"></div></div>'
      : '<div class="lightbox-video-empty">No reel uploaded yet.</div>';

    var roleLabel = PROFILE_ROLE_LABELS[profile.role] || profile.role || "";
    var photoHtml = profile.photoURL
      ? '<img class="profile-lightbox-photo" src="' + escapeHtml(profile.photoURL) + '" alt="">'
      : '<div class="profile-lightbox-photo profile-lightbox-photo-placeholder">' +
        escapeHtml((profile.displayName || "?").trim().slice(0, 1).toUpperCase()) + "</div>";

    els.lightboxContent.innerHTML =
      videoHtml +
      '<div class="lightbox-body">' +
      '<div class="lightbox-title-row">' +
      '<div class="profile-lightbox-head">' +
      photoHtml +
      "<div>" +
      '<h2 class="lightbox-title">' + escapeHtml(profile.displayName || "Untitled") + verifiedBadgeHtml(profile.uid) + "</h2>" +
      '<p class="lightbox-subtitle">' + escapeHtml(roleLabel) + "</p>" +
      "</div></div>" +
      '<div class="lightbox-title-actions">' +
      (id
        ? '<button type="button" class="lightbox-widen-btn" title="Widen player" aria-label="Toggle player size">⤢</button>' +
          '<button type="button" class="lightbox-crop-btn" title="Crop to 4:3" aria-label="Toggle 4:3 crop">4:3</button>'
        : "") +
      shareButtonHtml(profileHash(profile), profile.displayName || "MVG Library profile") +
      "</div>" +
      "</div>" +
      (profile.uid !== currentUser.uid
        ? '<div class="profile-lightbox-actions" id="profileRequestArea">' +
          '<button type="button" class="profile-request-btn" disabled>Checking…</button>' +
          "</div>"
        : "") +
      (profile.location ? '<div class="profile-lightbox-map" id="profileLightboxMap"></div>' : "") +
      (profile.locationLabel ? '<p class="profile-card-location">' + ICON_PIN + ' ' + escapeHtml(profile.locationLabel) + "</p>" : "") +
      (profile.bio ? '<p class="lightbox-desc">' + escapeHtml(profile.bio) + "</p>" : "") +
      profileCreditsHtml(profile) +
      profileVerifyAreaHtml(profile) +
      "</div>";

    els.lightbox.hidden = false;
    els.lightboxPanel.scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
    // See the matching call in openLightbox() -- same reasoning, just a
    // profile hash instead of a video one.
    history.replaceState(history.state, "", location.pathname + location.search + profileHash(profile));
    applyLightboxSize();
    applyLightboxCrop();

    if (profile.location) {
      profileLightboxMapInstance = L.map("profileLightboxMap", {
        dragging: false, scrollWheelZoom: false, zoomControl: false,
        doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false
      }).setView([profile.location.lat, profile.location.lng], 9);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap contributors",
        maxZoom: 18
      }).addTo(profileLightboxMapInstance);
      L.marker([profile.location.lat, profile.location.lng]).addTo(profileLightboxMapInstance);
      setTimeout(function () { if (profileLightboxMapInstance) profileLightboxMapInstance.invalidateSize(); }, 0);
    }

    if (id) {
      var uidAtOpen = profile.uid;
      loadYouTubeAPI(function () {
        if (els.lightbox.hidden || state.lightboxProfileUid !== uidAtOpen) return;
        state.lightboxPlayer = new YT.Player("lightboxPlayerTarget", {
          videoId: id,
          playerVars: { autoplay: loadAutoplayPref() ? 1 : 0, rel: 0, controls: state.lightboxCrop ? 0 : 1 }
        });
      });
    }

    if (profile.uid !== currentUser.uid) {
      var profileUidAtOpen = profile.uid;
      checkCollabStatus(profile.uid).then(function (req) {
        if (els.lightbox.hidden || state.lightboxProfileUid !== profileUidAtOpen) return;
        renderProfileRequestArea(profile, req);
      });
    } else if (!verifiedProfileUids[profile.uid] && findCatalogCreditsForProfile(profile).length) {
      var ownUidAtOpen = profile.uid;
      checkVerificationStatus(profile.uid).then(function (pending) {
        if (els.lightbox.hidden || state.lightboxProfileUid !== ownUidAtOpen) return;
        renderProfileVerifyArea(pending);
      });
    }
  }

  // ---- "Request to collaborate" -- the first real matchmaking action ---
  // No in-app messaging yet, so an accepted request's whole job is to swap
  // emails (each side's own, taken from their own auth token -- see
  // firestore.rules) so people can actually follow up outside the app.
  function collabRequestsRef() { return db.collection("collabRequests"); }

  // Checks both directions -- a profile might have already requested ME
  // before I open theirs, and that should read as "respond to their
  // request", not offer to send a duplicate one.
  function checkCollabStatus(otherUid) {
    var mine = collabRequestsRef().where("fromUid", "==", currentUser.uid).where("toUid", "==", otherUid).limit(1).get();
    var theirs = collabRequestsRef().where("fromUid", "==", otherUid).where("toUid", "==", currentUser.uid).limit(1).get();
    return Promise.all([mine, theirs]).then(function (snaps) {
      var doc = !snaps[0].empty ? snaps[0].docs[0] : (!snaps[1].empty ? snaps[1].docs[0] : null);
      if (!doc) return null;
      var data = doc.data();
      data.id = doc.id;
      return data;
    }).catch(function (err) {
      console.error("Checking collab status failed:", err);
      return null;
    });
  }

  function renderProfileRequestArea(profile, req) {
    var area = document.getElementById("profileRequestArea");
    if (!area) return; // lightbox moved on already
    if (!req) {
      area.innerHTML = '<button type="button" class="profile-request-btn" id="profileRequestBtn" data-uid="' + escapeHtml(profile.uid) + '">Request to collaborate</button>';
      return;
    }
    if (req.status === "pending" && req.fromUid === currentUser.uid) {
      area.innerHTML = '<button type="button" class="profile-request-btn" disabled>Request sent</button>' +
        '<button type="button" class="profile-delete-btn" data-request-action="rescind" data-id="' + escapeHtml(req.id) + '">Rescind</button>';
      return;
    }
    if (req.status === "pending") {
      area.innerHTML = '<button type="button" class="profile-request-btn is-active" id="profileViewIncomingBtn">This person wants to collaborate — respond in Requests</button>';
      return;
    }
    if (req.status === "accepted") {
      area.innerHTML = '<button type="button" class="profile-request-btn is-active" data-message-uid="' + escapeHtml(profile.uid) + '" data-message-name="' + escapeHtml(profile.displayName || "") + '">Connected — Message</button>';
      return;
    }
    area.innerHTML = '<button type="button" class="profile-request-btn" disabled>Request declined</button>';
  }

  function sendCollabRequest(profile) {
    var message = window.prompt("Say a little about what you'd like to collaborate on (optional):", "") || "";
    if (message.length > 300) message = message.slice(0, 300);
    var area = document.getElementById("profileRequestArea");
    if (area) area.innerHTML = '<button type="button" class="profile-request-btn" disabled>Sending…</button>';
    collabRequestsRef().add({
      fromUid: currentUser.uid,
      fromEmail: currentUser.email,
      fromName: currentUser.displayName || currentUser.email,
      toUid: profile.uid,
      toName: profile.displayName || "",
      message: message,
      status: "pending",
      createdAt: Date.now()
    }).then(function () {
      renderProfileRequestArea(profile, { status: "pending", fromUid: currentUser.uid });
    }).catch(function (err) {
      console.error("Sending collab request failed:", err);
      if (area) area.innerHTML = '<button type="button" class="profile-request-btn" id="profileRequestBtn" data-uid="' + escapeHtml(profile.uid) + '">Request to collaborate</button>';
      alert("Couldn't send that request -- please try again.");
    });
  }

  function renderRequestRow(req, direction) {
    var name = direction === "incoming" ? (req.fromName || "Someone") : (req.toName || "That profile");
    var statusLabel = req.status === "pending" ? "Pending" : req.status === "accepted" ? "Accepted" : "Declined";
    var actionsHtml = "";
    if (direction === "incoming" && req.status === "pending") {
      actionsHtml =
        '<button type="button" class="profile-delete-btn" data-request-action="decline" data-id="' + escapeHtml(req.id) + '">Decline</button>' +
        '<button type="button" class="media-strip-play-all" data-request-action="accept" data-id="' + escapeHtml(req.id) + '">Accept</button>';
    } else if (direction === "outgoing" && req.status === "pending") {
      actionsHtml = '<button type="button" class="profile-delete-btn" data-request-action="rescind" data-id="' + escapeHtml(req.id) + '">Rescind</button>';
    } else if (req.status === "accepted") {
      var otherUid = direction === "incoming" ? req.fromUid : req.toUid;
      actionsHtml = '<button type="button" class="profile-request-btn is-active" data-message-uid="' + escapeHtml(otherUid) + '" data-message-name="' + escapeHtml(name) + '">Message</button>';
    }
    return '<div class="profile-request-row">' +
      '<div class="profile-request-row-info">' +
      '<div class="profile-request-row-name">' + escapeHtml(name) + '</div>' +
      (req.message ? '<p class="profile-request-row-message">' + escapeHtml(req.message) + "</p>" : "") +
      '<div class="profile-request-row-status">' + statusLabel + "</div>" +
      "</div>" +
      (actionsHtml ? '<div class="profile-request-row-actions">' + actionsHtml + "</div>" : "") +
      "</div>";
  }

  function loadCollabRequests() {
    var incomingPromise = collabRequestsRef().where("toUid", "==", currentUser.uid).get();
    var outgoingPromise = collabRequestsRef().where("fromUid", "==", currentUser.uid).get();
    return Promise.all([incomingPromise, outgoingPromise]).then(function (snaps) {
      function toList(snap) {
        return snap.docs.map(function (doc) {
          var d = doc.data();
          d.id = doc.id;
          return d;
        }).sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      }
      var incoming = toList(snaps[0]);
      var outgoing = toList(snaps[1]);

      els.profileIncomingRequests.innerHTML = incoming.map(function (r) { return renderRequestRow(r, "incoming"); }).join("");
      els.profileIncomingEmpty.hidden = !!incoming.length;
      els.profileOutgoingRequests.innerHTML = outgoing.map(function (r) { return renderRequestRow(r, "outgoing"); }).join("");
      els.profileOutgoingEmpty.hidden = !!outgoing.length;

      var pendingIncomingCount = incoming.filter(function (r) { return r.status === "pending"; }).length;
      els.profileRequestsBadge.textContent = String(pendingIncomingCount);
      els.profileRequestsBadge.hidden = !pendingIncomingCount;
      notifyPendingRequests = pendingIncomingCount;
      renderCombinedNotifyBadge();
    }).catch(function (err) {
      console.error("Loading collab requests failed:", err);
    });
  }

  // ---- Site-wide notification badge --------------------------------------
  // Surfaces the same "pending incoming request" count Requests already
  // tracked (previously only visible once already on the Profiles page)
  // plus a lightweight DM "someone's waiting on a reply" count, on the
  // sidebar's Profiles link itself -- visible from the hamburger menu
  // regardless of which mode (Watch/Connect) or page you're currently on,
  // rather than only after already navigating into Connect > Requests.
  // Deliberately not a live listener (would mean two always-on Firestore
  // subscriptions per signed-in visitor for a nice-to-have counter) --
  // refreshed on sign-in and every time the menu opens instead.
  var notifyPendingRequests = 0;
  var notifyUnreadDms = 0;

  function renderCombinedNotifyBadge() {
    var total = notifyPendingRequests + notifyUnreadDms;
    els.sidebarProfilesBadge.textContent = String(total);
    els.sidebarProfilesBadge.hidden = !total;
  }

  function markDmThreadRead(threadId) {
    if (!currentUser) return;
    var patch = {};
    patch["lastReadAt_" + currentUser.uid] = Date.now();
    dmThreadRef(threadId).update(patch).catch(function (err) {
      console.error("Marking thread read failed:", err);
    });
  }

  // A thread counts as "waiting on you" if the last message wasn't yours
  // and arrived after your own lastReadAt_<uid> marker for that thread
  // (set by markDmThreadRead() whenever you actually open it) -- an
  // approximation of "unread" (per-thread, not per-message), which is
  // plenty for a simple notification count.
  function refreshUnreadDmCount() {
    if (!currentUser) { notifyUnreadDms = 0; renderCombinedNotifyBadge(); return Promise.resolve(); }
    var readField = "lastReadAt_" + currentUser.uid;
    return db.collection("dmThreads").where("participants", "array-contains", currentUser.uid).get().then(function (snap) {
      var count = 0;
      snap.forEach(function (doc) {
        var d = doc.data();
        if (!d.lastMessageAt || d.lastMessageFromUid === currentUser.uid) return;
        if (d.lastMessageAt > (d[readField] || 0)) count++;
      });
      notifyUnreadDms = count;
      renderCombinedNotifyBadge();
    }).catch(function (err) {
      console.error("Checking unread DMs failed:", err);
    });
  }

  function refreshNotificationBadge() {
    if (!currentUser) {
      notifyPendingRequests = 0;
      notifyUnreadDms = 0;
      renderCombinedNotifyBadge();
      return;
    }
    loadCollabRequests();
    refreshUnreadDmCount();
  }

  function respondToRequest(id, accept) {
    var update = accept
      ? { status: "accepted", respondedAt: Date.now(), toEmail: currentUser.email }
      : { status: "declined", respondedAt: Date.now() };
    if (!accept) {
      collabRequestsRef().doc(id).update(update).then(function () {
        loadCollabRequests();
      }).catch(function (err) {
        console.error("Responding to collab request failed:", err);
        alert("Couldn't update that request -- please try again.");
      });
      return;
    }
    // Accepting also writes a deterministic per-pair marker doc
    // (acceptedPairs) -- purely so dmThreads' create rule (firestore.rules)
    // can verify the two people are actually connected without an
    // arbitrary query. collabRequests doc IDs are auto-generated, not
    // derivable from the pair, so rules can't exists()-check one directly;
    // acceptedPairs reuses the same sortedPairId scheme as dmThreads so it
    // can.
    collabRequestsRef().doc(id).get().then(function (doc) {
      if (!doc.exists) throw new Error("Request no longer exists");
      var fromUid = doc.data().fromUid;
      var batch = db.batch();
      batch.update(collabRequestsRef().doc(id), update);
      batch.set(db.collection("acceptedPairs").doc(sortedPairId(fromUid, currentUser.uid)), {
        participants: [fromUid, currentUser.uid].sort(),
        acceptedAt: Date.now()
      });
      return batch.commit();
    }).then(function () {
      loadCollabRequests();
    }).catch(function (err) {
      console.error("Responding to collab request failed:", err);
      alert("Couldn't update that request -- please try again.");
    });
  }

  // Withdraws a still-pending outgoing request -- deletes the doc outright
  // rather than marking it "withdrawn", so the sender can just send a new
  // one later if they change their mind (sendCollabRequest()/
  // checkCollabStatus() have no separate handling for a withdrawn state,
  // they just see no request at all). Only ever offered for pending
  // requests (see renderRequestRow()/renderProfileRequestArea()) --
  // firestore.rules only allows the original sender to delete, and only
  // while still pending, so an accepted/declined request can't be erased
  // this way even if someone hand-crafts the call.
  function rescindCollabRequest(id, onDone) {
    collabRequestsRef().doc(id).delete().then(function () {
      if (onDone) onDone();
    }).catch(function (err) {
      console.error("Rescinding collab request failed:", err);
      alert("Couldn't rescind that request -- please try again.");
    });
  }

  els.profilesRequestsBtn.addEventListener("click", function () {
    showProfileRequestsView();
    loadCollabRequests();
  });

  els.profileRequestsBackBtn.addEventListener("click", showProfilesBrowse);

  els.profileRequestsView.addEventListener("click", function (e) {
    var messageBtn = e.target.closest("[data-message-uid]");
    if (messageBtn) {
      openDmThread(messageBtn.getAttribute("data-message-uid"), messageBtn.getAttribute("data-message-name"));
      return;
    }
    var actionBtn = e.target.closest("[data-request-action]");
    if (!actionBtn) return;
    var id = actionBtn.getAttribute("data-id");
    var action = actionBtn.getAttribute("data-request-action");
    if (action === "rescind") {
      rescindCollabRequest(id, loadCollabRequests);
      return;
    }
    respondToRequest(id, action === "accept");
  });

  // ---- Private 1:1 messaging -- only reachable via a "Message" action on
  // an accepted collab request (see acceptedPairs / respondToRequest
  // above), never a standalone inbox. Thread ID is a deterministic sorted
  // pair of UIDs, so there's at most one thread per pair and either
  // party's Message click resolves to the same doc.
  function sortedPairId(uidA, uidB) {
    return uidA < uidB ? uidA + "_" + uidB : uidB + "_" + uidA;
  }

  function dmThreadRef(threadId) { return db.collection("dmThreads").doc(threadId); }

  var dmThreadId = null;
  var dmMessagesUnsub = null;

  function ensureDmThread(otherUid) {
    var threadId = sortedPairId(currentUser.uid, otherUid);
    var ref = dmThreadRef(threadId);
    return ref.get().then(function (doc) {
      if (doc.exists) return threadId;
      return ref.set({
        participants: [currentUser.uid, otherUid].sort(),
        createdAt: Date.now()
      }).then(function () { return threadId; });
    });
  }

  function renderDmMessage(msg) {
    var mine = msg.fromUid === currentUser.uid;
    return '<div class="dm-message' + (mine ? " is-mine" : "") + '"><div class="dm-message-bubble">' + escapeHtml(msg.text) + "</div></div>";
  }

  function subscribeDmMessages(threadId) {
    if (dmMessagesUnsub) { dmMessagesUnsub(); dmMessagesUnsub = null; }
    dmMessagesUnsub = dmThreadRef(threadId).collection("messages").orderBy("createdAt", "asc").onSnapshot(function (snap) {
      var msgs = snap.docs.map(function (doc) { return doc.data(); });
      els.dmMessages.innerHTML = msgs.length
        ? msgs.map(renderDmMessage).join("")
        : '<p class="profiles-empty">No messages yet — say hi.</p>';
      els.dmMessages.scrollTop = els.dmMessages.scrollHeight;
    }, function (err) {
      console.error("Loading messages failed:", err);
      els.dmStatus.textContent = "Couldn't load messages.";
      els.dmStatus.className = "admin-status is-error";
      els.dmStatus.hidden = false;
    });
  }

  function openDmThread(otherUid, otherName) {
    els.dmModalTitle.textContent = "Message " + (otherName || "");
    els.dmMessages.innerHTML = '<p class="profiles-empty">Loading…</p>';
    els.dmStatus.hidden = true;
    els.dmComposerInput.value = "";
    els.dmSendBtn.disabled = true;
    els.dmModal.hidden = false;
    lockBodyScroll();
    pushModalHistory();
    var openedForUid = otherUid;
    ensureDmThread(otherUid).then(function (threadId) {
      if (els.dmModal.hidden || openedForUid !== otherUid) return; // closed or superseded while creating
      dmThreadId = threadId;
      els.dmSendBtn.disabled = false;
      subscribeDmMessages(threadId);
      markDmThreadRead(threadId);
      notifyUnreadDms = Math.max(0, notifyUnreadDms - 1);
      renderCombinedNotifyBadge();
    }).catch(function (err) {
      console.error("Opening thread failed:", err);
      els.dmMessages.innerHTML = "";
      els.dmStatus.textContent = "Couldn't open this conversation — please try again.";
      els.dmStatus.className = "admin-status is-error";
      els.dmStatus.hidden = false;
    });
  }

  function closeDmThread() {
    if (els.dmModal.hidden) return;
    if (dmMessagesUnsub) { dmMessagesUnsub(); dmMessagesUnsub = null; }
    dmThreadId = null;
    els.dmModal.hidden = true;
    unlockBodyScroll();
  }

  els.dmModal.addEventListener("click", function (e) {
    if (e.target.closest("#dmModalClose") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  els.dmComposerForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = els.dmComposerInput.value.trim();
    if (!text || !dmThreadId) return;
    els.dmSendBtn.disabled = true;
    var threadId = dmThreadId;
    dmThreadRef(threadId).collection("messages").add({
      fromUid: currentUser.uid,
      text: text,
      createdAt: Date.now()
    }).then(function () {
      return dmThreadRef(threadId).update({
        lastMessageText: text,
        lastMessageAt: Date.now(),
        lastMessageFromUid: currentUser.uid
      });
    }).then(function () {
      els.dmComposerInput.value = "";
      els.dmSendBtn.disabled = false;
      els.dmComposerInput.focus();
    }).catch(function (err) {
      console.error("Sending message failed:", err);
      els.dmSendBtn.disabled = false;
      els.dmStatus.textContent = "Message failed to send — please try again.";
      els.dmStatus.className = "admin-status is-error";
      els.dmStatus.hidden = false;
    });
  });

  // ---- TV Mode's Custom tab: pick a playlist as the channel's source ---
  function renderTVCustomPane() {
    var list = loadPlaylistsForDisplay();
    if (!list.length) {
      els.tvCustomList.innerHTML = '<p class="tv-custom-empty">No playlists yet. Add videos to one via the + button on a video, or save a search as a playlist from the Search page.</p>';
      return;
    }
    els.tvCustomList.innerHTML = list.map(function (p) {
      var active = state.tvCustomPlaylistId === p.id ? " is-active" : "";
      var nameHtml = (p.id === MY_QUEUE_ID ? ICON_QUEUE_CLOCK + " " : "") + escapeHtml(p.name);
      return '<button type="button" class="tv-custom-item' + active + '" data-id="' + escapeHtml(p.id) + '">' +
        '<span class="tv-custom-item-name">' + nameHtml + '</span>' +
        '<span class="tv-custom-item-count">' + p.rowNums.length + "</span>" +
        "</button>";
    }).join("");
  }

  els.tvCustomList.addEventListener("click", function (e) {
    var item = e.target.closest(".tv-custom-item");
    if (!item) return;
    var playlist = findPlaylist(item.getAttribute("data-id"));
    if (!playlist) return;
    var rows = playlist.rowNums.map(findRowByNum).filter(function (r) { return r && hasVideo(r); });
    if (!rows.length) {
      alert("This playlist has no playable videos yet.");
      return;
    }
    state.tvCustomPool = rows;
    state.tvCustomPlaylistId = playlist.id;
    renderTVCustomPane();
    armTV();
  });

  // Read-only view of another signed-in user's public favorites
  // (/publicFavorites/{uid}, world-readable -- see firestore.rules).
  // Reuses the same #favoritesStrip page/UI as your own favorites, just
  // pointed at their list and title instead.
  function renderSharedFavorites(uid) {
    db.collection("publicFavorites").doc(uid).get().then(function (doc) {
      if (!doc.exists) {
        alert("This favorites link isn't available -- it may have been turned off.");
        return;
      }
      var data = doc.data();
      var ids = Array.isArray(data.favorites) ? data.favorites : [];
      sharedFavoritesUid = uid;
      favoritesPool = ids.map(findRowByNum).filter(Boolean);
      els.favoritesTitle.textContent = (data.displayName ? data.displayName + "'s" : "Shared") + " Favorites";
      els.favoritesShareBtn.hidden = true;
      els.favoritesShareStatus.hidden = true;
      favoritesStrip.render(favoritesPool);
      setDesktopView("favorites");
      setMobileView("favorites");
    }).catch(function (err) {
      console.error("Loading shared favorites failed:", err);
    });
  }

  // Unlike Featured (shuffled for variety), Spotlight is a small, deliberate
  // placement — kept in sheet row order rather than randomized. Reversed
  // (newest-flagged rowNum first) per explicit request.
  var hasSpotlightContent = false;
  function renderSpotlightSidebar(rows) {
    var picks = rows
      .filter(function (r) { return r.spotlight; })
      .sort(function (a, b) { return parseInt(b.rowNum, 10) - parseInt(a.rowNum, 10); })
      .slice(0, SPOTLIGHT_COUNT);

    hasSpotlightContent = picks.length > 0;
    if (!picks.length) {
      els.spotlightSidebar.hidden = true;
      return;
    }

    els.spotlightCards.innerHTML = picks.map(spotlightCardHtml).join("");

    els.spotlightSidebar.hidden = false;
    positionSpotlightSidebar();
  }

  function positionSpotlightSidebar() {
    var headerHeight = els.controls ? els.controls.getBoundingClientRect().height : 0;
    els.spotlightSidebar.style.top = (headerHeight + 12) + "px";
  }

  // Shared by Maui's Picks and any EXTRA_PICK_CURATORS section below --
  // same card shape either way, just a different filter over state.rows.
  function spotlightCardHtml(row) {
    var thumbAlt = escapeHtml((row.song || "Untitled") + (row.artist ? " — " + row.artist : ""));
    var thumb = videoThumbImgHtml(row, thumbAlt);
    var artistLine = row.artist || "";
    if (row.director) artistLine += (artistLine ? " · " : "") + "Dir. " + row.director;
    var descLine = row.description
      ? '<div class="spotlight-card-excerpt">' + escapeHtml(row.description) + "</div>"
      : "";
    var sponsoredBadge = row.sponsored
      ? '<span class="sponsored-badge">Sponsored</span>'
      : "";
    return (
      '<div class="spotlight-card" data-row="' + escapeHtml(row.rowNum) + '">' +
        '<div class="spotlight-card-thumb">' + thumb + sponsoredBadge + mediaVoteBtnHtml(row.rowNum, "media-vote-btn--overlay") + thumbAddBtnHtml(row.rowNum) + "</div>" +
        '<div class="spotlight-card-info">' +
          '<div class="spotlight-card-song">' + escapeHtml(row.song || "(untitled)") + "</div>" +
          '<div class="spotlight-card-artist">' + escapeHtml(artistLine) + "</div>" +
          descLine +
        "</div>" +
      "</div>"
    );
  }

  // Scaffold for additional admin-curated picks sections beyond Maui's
  // Picks -- deliberately starts empty, so this renders nothing and is a
  // complete no-op today. To activate one: add an entry here (id must be
  // lowercase, matching parsePicksBy()'s normalization) and put that same
  // id in the "Picks By" column (comma/pipe-separated, so a video can
  // belong to more than one curator's picks) for whichever rows should
  // appear in it. The section then shows up automatically -- no other
  // code change, no redeploy of anything but this one-line config edit.
  // Example: { id: "jane", label: "Jane's Picks" }
  var EXTRA_PICK_CURATORS = [];

  function renderExtraPicksSections(rows) {
    if (!EXTRA_PICK_CURATORS.length) { els.extraPicksSections.innerHTML = ""; return; }
    els.extraPicksSections.innerHTML = EXTRA_PICK_CURATORS.map(function (curator) {
      var picks = rows
        .filter(function (r) { return r.picksBy.indexOf(curator.id) !== -1; })
        .sort(function (a, b) { return parseInt(b.rowNum, 10) - parseInt(a.rowNum, 10); })
        .slice(0, SPOTLIGHT_COUNT);
      if (!picks.length) return "";
      return (
        '<aside class="spotlight-sidebar" data-curator="' + escapeHtml(curator.id) + '">' +
          '<div class="spotlight-sidebar-title">' + escapeHtml(curator.label) + "</div>" +
          '<div class="spotlight-sidebar-cards">' + picks.map(spotlightCardHtml).join("") + "</div>" +
        "</aside>"
      );
    }).join("");
  }

  // Delegated once on the shared container rather than per generated
  // <aside> -- innerHTML gets fully replaced on every render, which would
  // otherwise mean re-binding listeners on elements that no longer exist.
  els.extraPicksSections.addEventListener("click", function (e) {
    if (handleThumbAddBtnClick(e)) return;
    var voteBtn = e.target.closest(".media-vote-btn");
    if (voteBtn) {
      voteForRowNum(voteBtn.getAttribute("data-vote-rownum"), voteBtn);
      return;
    }
    var card = e.target.closest(".spotlight-card");
    if (!card) return;
    var row = findRowByNum(card.getAttribute("data-row"));
    if (row) openLightbox(row);
  });

  // ---- Viewer's Choice: top 5 by vote count, live from videoVotes -------
  // Sits above everything else on Home. #1/#2 get the bigger side-by-side
  // treatment, #3-5 a row underneath. Reads straight from videoVotes
  // (public, no auth needed) rather than needing the catalog loaded first --
  // each doc already carries its own artist/song/thumb snapshot (see
  // functions/index.js). Fails quiet (just stays hidden) rather than
  // showing an error on the homepage if firestore.rules/the Cloud Function
  // haven't been deployed yet, or if genuinely nobody's voted yet.
  var viewersChoiceUnsub = null;

  // Rank badge diameter/font-size, biggest at #1 -- same progressive-size
  // idea as the Top 5 This Week graphic (see LIST_GRAPHIC_ROW_WEIGHTS),
  // just as concrete pixel sizes here instead of a proportional split,
  // since these are small fixed-layout badges, not a scaled canvas.
  var VIEWERS_CHOICE_RANK_SIZES = [
    { badge: 44, font: 20 },
    { badge: 36, font: 17 },
    { badge: 30, font: 14 },
    { badge: 26, font: 13 },
    { badge: 22, font: 12 }
  ];

  function viewersChoiceCardHtml(v, rank) {
    var isTop = rank === 1;
    var size = VIEWERS_CHOICE_RANK_SIZES[rank - 1] || VIEWERS_CHOICE_RANK_SIZES[VIEWERS_CHOICE_RANK_SIZES.length - 1];
    return (
      '<div class="viewers-choice-card" data-rownum="' + escapeHtml(v.id) + '">' +
        '<div class="viewers-choice-thumb">' +
          (v.thumb ? '<img src="' + escapeHtml(v.thumb) + '" alt="" loading="lazy">' : "") +
          '<span class="viewers-choice-rank" style="width:' + size.badge + 'px;height:' + size.badge + 'px;font-size:' + size.font + 'px;">#' + rank + "</span>" +
          thumbAddBtnHtml(v.id) +
        "</div>" +
        '<div class="viewers-choice-info">' +
          '<div class="viewers-choice-title-row">' +
            '<div class="viewers-choice-title' + (isTop ? " is-top" : "") + '">' + escapeHtml(v.artist) + " — " + escapeHtml(v.song) + "</div>" +
            mediaVoteBtnHtml(v.id) +
          "</div>" +
          '<div class="viewers-choice-stats-row">' +
            '<span class="viewers-choice-count">' + (v.count || 0) + " vote" + ((v.count || 0) === 1 ? "" : "s") + "</span>" +
            (v.topVoter && v.topVoter.displayName
              ? '<span class="viewers-choice-voter">Top voter: ' + escapeHtml(v.topVoter.displayName) + "</span>"
              : "") +
          "</div>" +
        "</div>" +
      "</div>"
    );
  }

  // Cached so the site-config listener (see startSiteConfigListener()) can
  // re-render on an admin's hide/show toggle without needing a fresh votes
  // snapshot -- the votes themselves haven't changed, just whether to show them.
  var viewersChoiceLastEntries = [];

  function renderViewersChoice(entries) {
    viewersChoiceLastEntries = entries;
    // A "Reset ALL votes" (resetVideoVotes/resetAllVotes in
    // functions/index.js) zeroes videoVotes docs rather than deleting
    // them, so entries.length alone can still be > 0 right after a
    // reset -- check for an actual vote among them, not just any docs.
    if (state.hideViewersChoice || !entries.length || !entries.some(function (v) { return v.count > 0; })) {
      els.viewersChoiceSection.hidden = true;
      return;
    }
    els.viewersChoiceSection.hidden = false;
    els.viewersChoiceTop2.innerHTML = entries.slice(0, 2).map(function (v, i) {
      return viewersChoiceCardHtml(v, i + 1);
    }).join("");
    els.viewersChoiceRest.innerHTML = entries.slice(2, 5).map(function (v, i) {
      return viewersChoiceCardHtml(v, i + 3);
    }).join("");
  }

  // Site-wide (not per-device) homepage section visibility -- a single
  // public-read, admin-write doc (see firestore.rules), same shape as
  // channel/{id}. Listened to live so an admin's toggle (see
  // applySiteConfigToggles()/adminViewersChoiceToggle/adminFeaturedToggle)
  // takes effect on every already-open tab, not just a future page load.
  function startSiteConfigListener() {
    db.collection("siteConfig").doc("homepage").onSnapshot(function (doc) {
      var data = doc.exists ? doc.data() : {};
      state.hideViewersChoice = !!data.hideViewersChoice;
      state.hideFeatured = !!data.hideFeatured;
      state.hideUnplayableEntries = data.hideUnplayableEntries !== false;
      applySiteConfigToggles();
      renderViewersChoice(viewersChoiceLastEntries);
      if (state.rows.length) {
        renderFeaturedStrip(state.rows);
        renderLatestStrip(state.rows);
      }
    }, function (err) {
      console.error("Site config load failed:", err);
    });
  }

  function startViewersChoice() {
    if (viewersChoiceUnsub) return;
    viewersChoiceUnsub = db.collection("videoVotes").orderBy("count", "desc").limit(5)
      .onSnapshot(function (snap) {
        renderViewersChoice(snap.docs.map(function (doc) { return Object.assign({ id: doc.id }, doc.data()); }));
      }, function (err) {
        console.error("Viewer's Choice load failed:", err);
        els.viewersChoiceSection.hidden = true;
      });
  }

  els.viewersChoiceSection.addEventListener("click", function (e) {
    if (handleThumbAddBtnClick(e)) return;
    var voteBtn = e.target.closest(".media-vote-btn");
    if (voteBtn) {
      voteForRowNum(voteBtn.getAttribute("data-vote-rownum"), voteBtn);
      return;
    }
    var card = e.target.closest(".viewers-choice-card");
    if (!card) return;
    var row = findRowByNum(card.getAttribute("data-rownum"));
    if (row) openLightbox(row);
  });

  // ---- Discover: unbounded randomized browsing (see the HTML comment
  // above #discoverSection) -- not curated like Spotlight/Featured, just a
  // fresh random draw from the whole catalog, "See more" appending further
  // random picks indefinitely.
  var DISCOVER_INITIAL_DESKTOP = 30;
  var DISCOVER_INITIAL_MOBILE = 10;
  var DISCOVER_MORE_DESKTOP = 24;
  var DISCOVER_MORE_MOBILE = 8;

  var discoverShownSet = {}; // rowNum -> true, so repeats are avoided until a full lap's done

  function isMobileViewport() {
    return window.matchMedia("(max-width: 640px)").matches;
  }

  function discoverCardHtml(row) {
    var thumbAlt = escapeHtml((row.song || "Untitled") + (row.artist ? " — " + row.artist : ""));
    var thumb = videoThumbImgHtml(row, thumbAlt);
    var artistLine = row.artist || "";
    if (row.director) artistLine += (artistLine ? " · " : "") + "Dir. " + row.director;
    return '<div class="spotlight-card" data-row="' + escapeHtml(row.rowNum) + '">' +
      '<div class="spotlight-card-thumb">' + thumb + thumbAddBtnHtml(row.rowNum) + "</div>" +
      '<div class="spotlight-card-info">' +
        '<div class="spotlight-card-song">' + escapeHtml(row.song || "(untitled)") + "</div>" +
        '<div class="spotlight-card-artist">' + escapeHtml(artistLine) + "</div>" +
      "</div>" +
    "</div>";
  }

  // Random sample of `count` NEW rows (not shown yet this session). Once
  // fewer than `count` unseen rows remain, starts a fresh lap through the
  // whole catalog instead of just dead-ending once everything's been shown
  // once -- the whole point of "unbounded".
  //
  // With preferred genres set (see PREFERRED_GENRES_KEY), the sample leans
  // toward them at DISCOVER_PREFERRED_RATIO instead of picking uniformly --
  // deliberately a WEIGHT, not a filter: the rest of the catalog stays
  // mixed in, and a real preference never means fewer results (a short
  // preferred pool gets backfilled from everything else). That's what
  // keeps this an honest "no algorithm" section rather than a quiet
  // recommendation engine wearing a browsing UI -- it's a taste you
  // declared and can change anytime in Settings, not an engagement model
  // guessing at you.
  var DISCOVER_PREFERRED_RATIO = 0.7;

  function sampleDiscoverRows(count) {
    var pool = state.rows.filter(function (r) { return hasVideo(r) && !r.brokenThumb && !discoverShownSet[r.rowNum]; });
    if (pool.length < count) {
      discoverShownSet = {};
      pool = state.rows.filter(function (r) { return hasVideo(r) && !r.brokenThumb; });
    }

    var preferred = loadPreferredGenres();
    if (!preferred.length) return shuffle(pool).slice(0, count);

    var preferredSet = {};
    preferred.forEach(function (key) { preferredSet[key] = true; });
    var preferredPool = [];
    var otherPool = [];
    pool.forEach(function (r) {
      var isPreferred = tvGenreGroupsForRow(r).some(function (g) { return preferredSet[g]; });
      (isPreferred ? preferredPool : otherPool).push(r);
    });

    var wantPreferred = Math.round(count * DISCOVER_PREFERRED_RATIO);
    var picks = shuffle(preferredPool).slice(0, wantPreferred)
      .concat(shuffle(otherPool).slice(0, count - Math.min(wantPreferred, preferredPool.length)));
    if (picks.length < count) {
      var used = {};
      picks.forEach(function (r) { used[r.rowNum] = true; });
      var leftover = pool.filter(function (r) { return !used[r.rowNum]; });
      picks = picks.concat(shuffle(leftover).slice(0, count - picks.length));
    }
    return shuffle(picks);
  }

  function appendDiscoverRows(count) {
    var picks = sampleDiscoverRows(count);
    picks.forEach(function (r) { discoverShownSet[r.rowNum] = true; });
    els.discoverGrid.insertAdjacentHTML("beforeend", picks.map(discoverCardHtml).join(""));
  }

  function renderDiscoverSection(rows) {
    if (!rows.some(hasVideo)) { els.discoverSection.hidden = true; return; }
    els.discoverSection.hidden = false;
    els.discoverGrid.innerHTML = "";
    discoverShownSet = {};
    appendDiscoverRows(isMobileViewport() ? DISCOVER_INITIAL_MOBILE : DISCOVER_INITIAL_DESKTOP);
  }

  els.discoverSeeMoreBtn.addEventListener("click", function () {
    appendDiscoverRows(isMobileViewport() ? DISCOVER_MORE_MOBILE : DISCOVER_MORE_DESKTOP);
  });

  els.discoverGrid.addEventListener("click", function (e) {
    if (handleThumbAddBtnClick(e)) return;
    var card = e.target.closest(".spotlight-card");
    if (!card) return;
    var row = findRowByNum(card.getAttribute("data-row"));
    if (row) openLightbox(row);
  });

  // Latest posts from the self-hosted News/blog (blogPosts collection --
  // same data news.html reads), fetched once at startup. Independent of
  // the video catalog, so this has its own small fetch rather than
  // piggybacking on fetchData(). First 2 get the full big-thumbnail card
  // treatment; the rest (once there are that many recent posts) render as
  // a compact list below with a small thumbnail beside the text instead
  // of a full card, so the section can grow past 2 without repeating that
  // much visual weight.
  var NEWS_COUNT = 6;
  var NEWS_CARD_COUNT = 2;

  function renderBlogLatest(posts) {
    if (!posts || !posts.length) {
      els.blogLatestSidebar.hidden = true;
      return;
    }
    posts = posts.slice(0, NEWS_COUNT);
    var cardPosts = posts.slice(0, NEWS_CARD_COUNT);
    var extraPosts = posts.slice(NEWS_CARD_COUNT);

    els.blogLatestCards.innerHTML = cardPosts.map(function (post) {
      var url = "blog/" + encodeURIComponent(post.slug) + "/";
      var thumb = post.coverImageURL
        ? '<img src="' + escapeHtml(post.coverImageURL) + '" alt="' + escapeHtml(post.title) + '" loading="lazy">'
        : "";
      return (
        '<a class="spotlight-card blog-latest-card" href="' + escapeHtml(url) + '">' +
          '<div class="spotlight-card-thumb">' + thumb + "</div>" +
          '<div class="spotlight-card-info">' +
            '<div class="spotlight-card-song">' + escapeHtml(post.title) + "</div>" +
            '<div class="blog-latest-excerpt">' + escapeHtml(post.excerpt || "") + "</div>" +
          "</div>" +
        "</a>"
      );
    }).join("");

    if (extraPosts.length) {
      els.blogLatestExtra.innerHTML = extraPosts.map(function (post) {
        var url = "blog/" + encodeURIComponent(post.slug) + "/";
        var thumb = post.coverImageURL
          ? '<img src="' + escapeHtml(post.coverImageURL) + '" alt="' + escapeHtml(post.title) + '" loading="lazy">'
          : "";
        return (
          '<a class="blog-latest-extra-item" href="' + escapeHtml(url) + '">' +
            '<div class="blog-latest-extra-thumb">' + thumb + "</div>" +
            '<div class="blog-latest-extra-info">' +
              '<div class="blog-latest-extra-title">' + escapeHtml(post.title) + "</div>" +
              '<div class="blog-latest-excerpt">' + escapeHtml(post.excerpt || "") + "</div>" +
            "</div>" +
          "</a>"
        );
      }).join("");
      els.blogLatestExtra.hidden = false;
    } else {
      els.blogLatestExtra.hidden = true;
    }

    els.blogLatestSidebar.hidden = false;
  }

  function fetchBlogLatest() {
    db.collection("blogPosts").where("status", "==", "published").get().then(function (snap) {
      var posts = snap.docs.map(function (doc) { return doc.data(); });
      posts.sort(function (a, b) {
        var ta = a.publishedAt || a.createdAt, tb = b.publishedAt || b.createdAt;
        return (tb ? tb.toMillis() : 0) - (ta ? ta.toMillis() : 0);
      });
      renderBlogLatest(posts);
    }).catch(function (err) { console.error("News latest load error:", err); });
  }

  els.spotlightCards.addEventListener("click", function (e) {
    if (handleThumbAddBtnClick(e)) return;
    var voteBtn = e.target.closest(".media-vote-btn");
    if (voteBtn) {
      voteForRowNum(voteBtn.getAttribute("data-vote-rownum"), voteBtn);
      return;
    }
    var card = e.target.closest(".spotlight-card");
    if (!card) return;
    var row = findRowByNum(card.getAttribute("data-row"));
    if (row) openLightbox(row);
  });

  function isSameOriginUrl(url) {
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  // Renders a crossfading ad slideshow into any container, independent of
  // whoever else is showing the same ad list. Returns a handle so the caller
  // can stop its rotation timer once the container goes away (e.g. the
  // lightbox tearing down its content on every open/close) -- otherwise the
  // timeout chain runs forever against detached nodes.
  function renderAdSlideshowInto(container, ads, defaultSeconds) {
    var rotateTimer = null;
    function stop() { clearTimeout(rotateTimer); }

    if (!ads.length) {
      container.hidden = true;
      container.innerHTML = "";
      return { stop: stop };
    }

    container.innerHTML = ads.map(function (ad, i) {
      var img = '<img src="' + escapeHtml(ad.image) + '" alt="" loading="lazy">';
      // Same-site links (e.g. #submit) should navigate in place rather than
      // force a new tab; only genuinely external links get target="_blank".
      var isSameOrigin = ad.link && isSameOriginUrl(ad.link);
      var slideInner = ad.link
        ? '<a href="' + escapeHtml(ad.link) + '"' + (isSameOrigin ? "" : ' target="_blank" rel="noopener noreferrer"') + ">" + img + "</a>"
        : img;
      return '<div class="ad-slide' + (i === 0 ? " is-active" : "") + '">' + slideInner + "</div>";
    }).join("");
    container.hidden = false;

    if (ads.length <= 1) return { stop: stop };

    var slides = Array.prototype.slice.call(container.querySelectorAll(".ad-slide"));
    var index = 0;
    var paused = false;

    // A timeout chain (rather than setInterval) lets each ad carry its own
    // duration from the sheet instead of one fixed interval for all of them.
    function scheduleNext() {
      rotateTimer = setTimeout(function () {
        if (paused) { scheduleNext(); return; }
        slides[index].classList.remove("is-active");
        index = (index + 1) % slides.length;
        slides[index].classList.add("is-active");
        scheduleNext();
      }, Math.max(1, ads[index].seconds) * 1000);
    }

    container.onmouseenter = function () { paused = true; };
    container.onmouseleave = function () { paused = false; };

    scheduleNext();
    return { stop: stop };
  }

  // Shared by both persistent ad placements (sidebar vertical + top
  // horizontal), each pointed at its own sheet so they rotate independently.
  // onLoaded (optional) hands back the parsed ad list for reuse elsewhere,
  // e.g. the lightbox mirroring the top banner without a second fetch.
  function createAdSlideshow(container, csvUrl, defaultSeconds, onLoaded) {
    return function fetchAndRender() {
      if (!csvUrl) return;
      Papa.parse(csvUrl, {
        download: true,
        header: true,
        skipEmptyLines: true,
        complete: function (result) {
          var ads = result.data
            .map(function (row) {
              return {
                seconds: parseFloat(get(row, "Seconds")) || defaultSeconds,
                image: get(row, "Image"),
                link: get(row, "Link")
              };
            })
            .filter(function (ad) { return ad.image; });
          renderAdSlideshowInto(container, ads, defaultSeconds);
          if (onLoaded) onLoaded(ads);
        },
        error: function (err) {
          console.error("Ad sheet load error:", err);
        }
      });
    };
  }

  // null = the top-ad CSV hasn't finished loading yet; [] = loaded but empty.
  // The lightbox mirrors this banner, but opens independently of when the
  // fetch resolves -- on a cold app launch it competes with the (much
  // larger) main data fetch for bandwidth, so a video can easily get
  // tapped before this one lands. Rather than the lightbox just reading
  // whatever's in the cache at that instant (and silently showing nothing
  // if it's too early), callers wait via onTopAdsReady() so the banner
  // still appears once the data does arrive.
  var topAdsCache = null;
  var topAdsWaiters = [];
  function onTopAdsReady(cb) {
    if (topAdsCache !== null) { cb(topAdsCache); return; }
    topAdsWaiters.push(cb);
  }

  var lightboxAdController = null;
  var fetchTopAds = createAdSlideshow(els.adPlaceholder, TOP_AD_CSV_URL, TOP_AD_DEFAULT_SECONDS, function (ads) {
    topAdsCache = ads;
    topAdsWaiters.forEach(function (cb) { cb(ads); });
    topAdsWaiters = [];
  });

  function categoryTagClass(cat) {
    return CATEGORY_CLASS[cat] || "tag-default";
  }

  function letterBucket(str) {
    var ch = (str || "").trim().charAt(0).toUpperCase();
    if (/[0-9]/.test(ch)) return ch;
    if (/[A-Z]/.test(ch)) return ch;
    return "#";
  }

  function extractYouTubeId(url) {
    var m = String(url || "").match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
    return m ? m[1] : null;
  }

  function extractVimeoId(url) {
    var m = String(url || "").match(/vimeo\.com\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/|)(\d+)/);
    return m ? m[1] : null;
  }

  // Catalog entries carry a `youtube` and/or `vimeo` URL field (see
  // BULK_FIELD_ALIASES / the single add-edit form) -- this is the one place
  // that decides which provider a row's video actually is, so every
  // thumbnail/player call site branches through it instead of assuming
  // YouTube. youtube wins if a row somehow has both (shouldn't happen via
  // the admin UI, which treats them as alternatives).
  function getRowVideoRef(row) {
    var ytId = extractYouTubeId(row && row.youtube);
    if (ytId) return { provider: "youtube", id: ytId };
    // ~740 older entries have their Vimeo link sitting in the `youtube`
    // field (imported before `vimeo` existed) -- check there too, or they
    // read as having no video at all.
    var vimeoId = extractVimeoId(row && row.vimeo) || extractVimeoId(row && row.youtube);
    if (vimeoId) return { provider: "vimeo", id: vimeoId };
    return null;
  }

  function hasVideo(row) {
    return !!getRowVideoRef(row);
  }

  // YouTube has a predictable thumbnail URL per video ID (i.ytimg.com);
  // Vimeo doesn't, so its thumbnail is fetched once via oEmbed at
  // save-time and cached on the row as `vimeoThumb` (see
  // fetchVimeoThumbnail() / the admin add-edit and bulk-import submit
  // paths) rather than hit Vimeo's API on every visitor pageview.
  function getRowThumbUrl(row) {
    var ref = getRowVideoRef(row);
    if (!ref) return null;
    if (ref.provider === "youtube") return "https://i.ytimg.com/vi/" + ref.id + "/mqdefault.jpg";
    return row.vimeoThumb || null;
  }

  function videoThumbImgHtml(row, altText) {
    var src = getRowThumbUrl(row);
    return src ? '<img src="' + src + '" alt="' + altText + '" loading="lazy">' : "";
  }

  var vimeoApiReady = false;
  var vimeoApiCallbacks = [];
  function loadVimeoAPI(cb) {
    if (vimeoApiReady) { cb(); return; }
    vimeoApiCallbacks.push(cb);
    if (vimeoApiCallbacks.length > 1) return;
    var tag = document.createElement("script");
    tag.onload = function () {
      vimeoApiReady = true;
      vimeoApiCallbacks.forEach(function (fn) { fn(); });
      vimeoApiCallbacks = [];
    };
    tag.src = "https://player.vimeo.com/api/player.js";
    document.head.appendChild(tag);
  }

  // Common surface over YT.Player and Vimeo.Player so the three player-
  // creation call sites (profile reel, TV Mode, video-detail lightbox)
  // don't each need their own provider branch. `targetElId` is an empty
  // container div both SDKs replace with their own iframe in place.
  var YT_ERROR_NO_REFERRER = 153;
  function createVideoPlayer(targetElId, ref, opts) {
    opts = opts || {};
    if (ref.provider === "youtube") {
      loadYouTubeAPI(function () {
        if (opts.isStale && opts.isStale()) return;
        var player = new YT.Player(targetElId, {
          videoId: ref.id,
          playerVars: { autoplay: opts.autoplay ? 1 : 0, rel: 0, controls: opts.controls === false ? 0 : 1 },
          events: {
            // Firing opts.onReady() synchronously right after `new
            // YT.Player(...)` returns (the old code) was calling it
            // before the player was actually API-ready -- the
            // constructor returns immediately, but methods like
            // mute()/setVolume() aren't real until YouTube's OWN
            // onReady event fires. Harmless as long as nothing called
            // player methods from inside onReady, which is exactly
            // what broke once TV Mode's custom controls started doing
            // that (applyTVPlaybackState()) -- "player.unMute is not a
            // function" from inside YouTube's own widget script.
            onReady: function () { if (opts.onReady) opts.onReady(player); },
            onStateChange: function (e) {
              if (opts.onEnded && e.data === YT.PlayerState.ENDED) opts.onEnded();
              if (opts.onPlay && e.data === YT.PlayerState.PLAYING) opts.onPlay();
            },
            onError: function (e) {
              // 2: bad video ID, 5: player failure, 100: not found/private,
              // 101 & 150: embedding disabled by the owner, 153: YouTube got
              // no referrer from this browser (YT_ERROR_NO_REFERRER). Every
              // code means nothing will play, so all of them are reported --
              // an unhandled one leaves the viewer stuck on YouTube's error
              // screen. The code is passed on because 153 fails for every
              // video, so skipping to the next one can't help.
              if (opts.onError) opts.onError(e.data);
            }
          }
        });
      });
    } else {
      loadVimeoAPI(function () {
        if (opts.isStale && opts.isStale()) return;
        var player = new Vimeo.Player(targetElId, {
          id: ref.id,
          autoplay: !!opts.autoplay,
          controls: opts.controls !== false
        });
        player.on("ended", function () { if (opts.onEnded) opts.onEnded(); });
        player.on("error", function () { if (opts.onError) opts.onError(); });
        if (opts.onPlay) player.on("play", opts.onPlay);
        if (opts.onReady) opts.onReady(player);
      });
    }
  }

  // One-time lookup of a Vimeo video's thumbnail via its public oEmbed
  // endpoint (CORS-enabled) -- called at admin save-time (single add/edit
  // and bulk-import preview), not per-visitor, so the public site never
  // needs to talk to Vimeo directly. Resolves null on any failure (private/
  // deleted video, network error) rather than rejecting, since a missing
  // thumbnail shouldn't block saving the entry.
  function fetchVimeoThumbnail(vimeoId) {
    return fetch("https://vimeo.com/api/oembed.json?url=" + encodeURIComponent("https://vimeo.com/" + vimeoId))
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) { return (data && data.thumbnail_url) || null; })
      .catch(function () { return null; });
  }

  // Admin-only "Download cover art" (lightbox, TV Mode) -- same approach
  // manage-entries.js/admin-intake.js already use: YouTube's CDN serves
  // maxresdefault.jpg per video but doesn't 404 when it's unavailable (a
  // small gray placeholder comes back instead), so a size check picks the
  // fallback (sddefault, then hqdefault) rather than trusting a 200.
  // Cross-origin, so a plain <a download> wouldn't force a save -- fetched
  // as a blob and downloaded via an object URL instead. Vimeo has no
  // predictable thumbnail URL by ID, so it reuses whatever vimeoThumb was
  // already resolved at import time, falling back to a fresh oEmbed call.
  var COVER_ART_SIZES = ["maxresdefault", "sddefault", "hqdefault"];

  function downloadCoverArtBlob(blob, filenameBase) {
    var objectUrl = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = objectUrl;
    a.download = filenameBase + ".jpg";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
  }

  function downloadCoverArt(row, btn) {
    var originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = "…";
    var filenameBase = ((row.artist ? row.artist + "-" : "") + (row.song || "cover")).replace(/[^a-z0-9]+/gi, "-").slice(0, 60) || "cover";

    function finish() {
      btn.disabled = false;
      btn.textContent = originalLabel;
    }

    var videoRef = getRowVideoRef(row);
    if (videoRef && videoRef.provider === "youtube") {
      (function tryNext(i) {
        if (i >= COVER_ART_SIZES.length) { finish(); return; }
        fetch("https://i.ytimg.com/vi/" + videoRef.id + "/" + COVER_ART_SIZES[i] + ".jpg")
          .then(function (res) { if (!res.ok) throw new Error("not found"); return res.blob(); })
          .then(function (blob) {
            if (blob.size < 2000) throw new Error("placeholder image"); // unavailable-size stand-in, not a real thumbnail
            downloadCoverArtBlob(blob, filenameBase);
            finish();
          })
          .catch(function () { tryNext(i + 1); });
      })(0);
    } else if (videoRef && videoRef.provider === "vimeo") {
      (row.vimeoThumb ? Promise.resolve(row.vimeoThumb) : fetchVimeoThumbnail(videoRef.id)).then(function (url) {
        if (!url) { finish(); return; }
        return fetch(url).then(function (res) { return res.blob(); }).then(function (blob) {
          downloadCoverArtBlob(blob, filenameBase);
          finish();
        });
      }).catch(finish);
    } else {
      finish();
    }
  }

  function teardownTV() {
    teardownChannelMode();
    if (stopArmedStaticNoise) { stopArmedStaticNoise(); stopArmedStaticNoise = null; }
    stopTVSeekPoll();
    state.tv.active = false;
    state.tv.started = false;
    if (state.tv.player && state.tv.player.destroy) {
      try { state.tv.player.destroy(); } catch (e) {}
    }
    state.tv.player = null;
    state.tv.shellBuilt = false;
    els.tvSkipBtn.hidden = true;
    els.tvPrevBtn.hidden = true;
    els.tvPlayPauseBtn.hidden = true;
    els.tvMuteBtn.hidden = true;
    els.tvVolumeSlider.hidden = true;
    els.tvSeekRow.hidden = true;
    els.tvReportLink.hidden = true;
    els.tvPowerSwitch.hidden = true;
    els.tvFavBtn.hidden = true;
    els.tvVoteBtn.hidden = true;
    els.tvPlaylistBtn.hidden = true;
    els.tvCropBtn.hidden = true;
    els.tvWidenBtn.hidden = true;
    els.tvFullscreenBtn.hidden = true;
    els.tvCcBtn.hidden = true;
    els.tvShareBtn.hidden = true;
    els.tvInfoBtn.hidden = true;
    els.tvAdminEditBtn.hidden = true;
    els.tvAdminDeleteBtn.hidden = true;
    els.tvAdminCoverBtn.hidden = true;
    els.tvInfoPanel.hidden = true;
  }

  var tvAdController = null;

  // Buckets/counts from the last full renderTVYearDial(), reused by
  // applyTVYearSelection() so dragging the dial only has to reposition the
  // hand and flip a couple of classes/text nodes per pointermove instead of
  // rebuilding all ~80 tick elements every frame.
  var tvYearDialCache = { buckets: [], counts: {}, totalRows: 0 };

  // A ring of short tick buttons around a center hub, instead of a
  // dropdown -- picking a decade is more "spin the dial" than "look up an
  // exact value," so it gets the same playful treatment as the genre tiles.
  // Positions are computed here (percent left/top around the ring) rather
  // than with CSS trig, matching the word-cloud sphere's approach elsewhere
  // in this codebase. The center hub shows the full label + count for
  // whatever's selected (or the totals when nothing is) and doubles as the
  // reset-to-All control.
  function renderTVYearDial(rows) {
    var buckets = activeYearBuckets(rows);
    var counts = {};
    buckets.forEach(function (b) { counts[b.key] = 0; });
    rows.forEach(function (r) {
      var k = tvYearBucketForRow(r);
      if (k != null && counts.hasOwnProperty(k)) counts[k]++;
    });
    tvYearDialCache.buckets = buckets;
    tvYearDialCache.counts = counts;
    tvYearDialCache.totalRows = rows.length;

    // "Years" mode can have 80+ ticks -- too many for a per-tick label to
    // stay readable, so those render as a big clock face instead of the
    // Eras/Decades circular buttons: a ring of small minute-notch marks
    // (always visible, not just on hover/active -- see .tv-year-tick-mark)
    // sitting near the outer edge of a drawn circle, with a hand pointing
    // at whichever's selected since 80 near-identical notches are hard to
    // tell apart otherwise. The center hub shows the label once one's
    // tapped.
    var fine = state.tvYearGranularity === "years";
    els.tvYearDialRing.classList.toggle("is-fine", fine);
    var n = buckets.length;
    // Percent of the ring's own box -- fine ticks sit closer to the drawn
    // circle's edge. Pulled in slightly (was 46/42) so the desktop-bigger
    // ring (see .tv-year-dial-ring's min-width:641px override in
    // styles.css) doesn't push tick buttons past the 280px side-panel
    // column's edge -- the column width itself is unchanged.
    var radius = fine ? 43 : 39;
    var ticksHtml = "";
    buckets.forEach(function (b, i) {
      var angleDeg = n ? -90 - (360 / n) * i : -90; // start at 12 o'clock, go counter-clockwise
      var cssRotate = angleDeg + 90; // convert to a CSS rotate() where 0deg = up, clockwise-positive
      var angleRad = angleDeg * Math.PI / 180;
      var x = 50 + radius * Math.cos(angleRad);
      var y = 50 + radius * Math.sin(angleRad);
      var active = state.year === b.key ? " is-active" : "";
      var label = " (" + counts[b.key] + ")";
      if (fine) {
        ticksHtml += '<button type="button" class="tv-year-tick tv-year-tick-fine' + active + '" data-year="' + escapeHtml(b.key) +
          '" style="left:' + x.toFixed(2) + '%;top:' + y.toFixed(2) + '%;transform:translate(-50%, -50%) rotate(' + cssRotate.toFixed(1) + 'deg);" aria-label="' +
          escapeHtml(b.label) + label + '"><span class="tv-year-tick-mark"></span></button>';
      } else {
        ticksHtml += '<button type="button" class="tv-year-tick' + active + '" data-year="' + escapeHtml(b.key) +
          '" style="left:' + x.toFixed(2) + '%;top:' + y.toFixed(2) + '%;" aria-label="' +
          escapeHtml(b.label) + label + '">' + escapeHtml(b.shortLabel) + "</button>";
      }
    });

    // Hand comes before the center hub in the DOM (and neither has an
    // explicit z-index) so the opaque hub -- painted later -- covers the
    // hand's base instead of the hand poking out from underneath it.
    els.tvYearDialRing.innerHTML = ticksHtml +
      '<div class="tv-year-dial-hand"></div>' +
      '<button type="button" class="tv-year-dial-center" id="tvYearDialCenter">' +
        '<span class="tv-year-dial-center-label"></span>' +
        '<span class="tv-year-dial-center-count"></span>' +
      "</button>";

    Array.prototype.forEach.call(els.tvYearLever.querySelectorAll(".tv-year-lever-opt"), function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-granularity") === state.tvYearGranularity);
    });

    applyTVYearSelection(state.year);
  }

  // Cheap visual-only update (active tick, hand angle, center hub text) --
  // used both by the click/tap path and on every pointermove while dragging
  // the dial, where rebuilding all ~80 tick elements per frame would be too
  // slow. Does NOT touch state.mvgOnly/render()/the actual filtered pool --
  // callers decide when to commit that (immediately for a tap, only at
  // drag-end for a drag, so whipping the dial around doesn't reload the
  // player 30 times a second).
  function applyTVYearSelection(key) {
    state.year = key;
    // Picking (or even just browsing) an Era/Decade/Year value means the
    // viewer wants catalog-wide filtering again, not a fixed playlist.
    state.tvCustomPool = null;
    state.tvCustomPlaylistId = null;
    var buckets = tvYearDialCache.buckets;
    var counts = tvYearDialCache.counts;
    var n = buckets.length;
    var selected = null;
    var selectedIndex = -1;
    buckets.forEach(function (b, i) {
      if (b.key === key) { selected = b; selectedIndex = i; }
    });

    Array.prototype.forEach.call(els.tvYearDialRing.querySelectorAll(".tv-year-tick"), function (el) {
      el.classList.toggle("is-active", el.getAttribute("data-year") === key);
    });

    var hand = els.tvYearDialRing.querySelector(".tv-year-dial-hand");
    if (hand) {
      var angleDeg = selectedIndex >= 0 && n ? -90 - (360 / n) * selectedIndex : -90;
      hand.style.transform = "translateX(-50%) rotate(" + (angleDeg + 90).toFixed(1) + "deg)";
    }

    var fine = state.tvYearGranularity === "years";
    var centerLabel = selected ? selected.label : (fine ? "All Years" : "All " + (state.tvYearGranularity === "decades" ? "Decades" : "Eras"));
    var centerCount = (selected ? counts[selected.key] : tvYearDialCache.totalRows) + " videos";
    var labelEl = els.tvYearDialRing.querySelector(".tv-year-dial-center-label");
    var countEl = els.tvYearDialRing.querySelector(".tv-year-dial-center-count");
    if (labelEl) labelEl.textContent = centerLabel;
    if (countEl) countEl.textContent = centerCount;
  }

  els.tvYearLever.addEventListener("click", function (e) {
    var opt = e.target.closest(".tv-year-lever-opt");
    if (!opt) return;
    var granularity = opt.getAttribute("data-granularity");
    if (granularity === state.tvYearGranularity) return;
    state.tvYearGranularity = granularity;
    state.year = ""; // bucket keys aren't comparable across granularities
    renderTVYearDial(state.rows);
    render();
  });

  // Drag-to-tune: press anywhere on the ring (or the initial tick you land
  // on) and drag around it like a real dial -- the nearest bucket is
  // computed from the pointer's angle relative to the ring's center, not
  // from which element is under the cursor, so it tracks smoothly between
  // ticks instead of only reacting when the pointer happens to cross one.
  // A label follows the pointer showing what you'd land on; the actual
  // filter (render()) only commits on release, so spinning through many
  // buckets doesn't reload the player dozens of times.
  var tvYearDragActive = false;
  var tvYearDragMoved = false;

  function tvYearBucketForClientPoint(clientX, clientY) {
    var buckets = tvYearDialCache.buckets;
    var n = buckets.length;
    if (!n) return null;
    var rect = els.tvYearDialRing.getBoundingClientRect();
    var dx = clientX - (rect.left + rect.width / 2);
    var dy = clientY - (rect.top + rect.height / 2);
    var angleDeg = Math.atan2(dy, dx) * 180 / Math.PI;
    var step = 360 / n;
    // Inverse of the placement formula in renderTVYearDial()
    // (angleDeg(tick_i) = -90 - step*i), solved for the nearest i.
    var idx = Math.round((((-90 - angleDeg) % 360) + 360) % 360 / step) % n;
    return buckets[idx];
  }

  function tvYearDragTo(clientX, clientY) {
    var bucket = tvYearBucketForClientPoint(clientX, clientY);
    if (!bucket) return;
    if (state.year !== bucket.key) applyTVYearSelection(bucket.key);
    els.tvYearDragLabel.textContent = bucket.label;
    els.tvYearDragLabel.style.left = clientX + "px";
    els.tvYearDragLabel.style.top = clientY + "px";
    els.tvYearDragLabel.hidden = false;
  }

  els.tvYearDialRing.addEventListener("pointerdown", function (e) {
    if (e.target.closest("#tvYearDialCenter")) return; // hub keeps its own tap-to-reset
    tvYearDragActive = true;
    tvYearDragMoved = false;
    try { els.tvYearDialRing.setPointerCapture(e.pointerId); } catch (err) {}
    tvYearDragTo(e.clientX, e.clientY);
  });

  els.tvYearDialRing.addEventListener("pointermove", function (e) {
    if (!tvYearDragActive) return;
    tvYearDragMoved = true;
    tvYearDragTo(e.clientX, e.clientY);
  });

  function tvYearDragEnd() {
    if (!tvYearDragActive) return;
    tvYearDragActive = false;
    els.tvYearDragLabel.hidden = true;
    render();
  }
  els.tvYearDialRing.addEventListener("pointerup", tvYearDragEnd);
  els.tvYearDialRing.addEventListener("pointercancel", tvYearDragEnd);

  // Keyboard/no-pointer-movement fallback (Tab to a tick, press Enter/
  // Space; or a plain click) -- suppressed after an actual drag gesture so
  // the click a pointerup naturally fires afterward doesn't re-trigger a
  // second, possibly different, selection.
  els.tvYearDialRing.addEventListener("click", function (e) {
    if (tvYearDragMoved) { tvYearDragMoved = false; return; }
    var center = e.target.closest("#tvYearDialCenter");
    if (center) {
      applyTVYearSelection("");
      render();
      return;
    }
    var tick = e.target.closest(".tv-year-tick");
    if (tick) {
      applyTVYearSelection(tick.getAttribute("data-year"));
      render();
    }
  });

  // Colorful tappable tiles instead of a dropdown -- genre is a "browse by
  // vibe" pick in TV Mode, not a precise lookup, so it gets the more playful
  // treatment. Counts (over the full catalog, not the currently-armed pool)
  // help set expectations before tapping. Re-rendered on every tap so the
  // active tile's highlight stays in sync.
  function renderTVGenreGrid(rows) {
    var counts = {};
    TV_GENRE_GROUPS.forEach(function (g) { counts[g.key] = 0; });
    rows.forEach(function (r) {
      tvGenreGroupsForRow(r).forEach(function (key) { counts[key]++; });
    });
    var html = '<button type="button" class="tv-genre-tile tv-genre-tile-all' +
      (state.genre === "" ? " is-active" : "") + '" data-genre="">All Genres</button>';
    TV_GENRE_GROUPS.forEach(function (g) {
      var active = state.genre === g.key ? " is-active" : "";
      html += '<button type="button" class="tv-genre-tile' + active + '" data-genre="' + g.key +
        '"><span class="tv-genre-tile-label">' + escapeHtml(g.label) +
        '</span><span class="tv-genre-tile-count">' + counts[g.key] + "</span></button>";
    });
    els.tvGenreGrid.innerHTML = html;
  }

  els.tvGenreGrid.addEventListener("click", function (e) {
    var tile = e.target.closest(".tv-genre-tile");
    if (!tile) return;
    var key = tile.getAttribute("data-genre");
    state.genre = state.genre === key ? "" : key; // tapping the active tile again clears it
    // Picking a genre means catalog-wide filtering again, not a fixed playlist.
    state.tvCustomPool = null;
    state.tvCustomPlaylistId = null;
    renderTVGenreGrid(state.rows);
    render();
  });

  // Swaps the shared Year filter (and the Genre dropdown, for a tile grid)
  // to TV Mode's coarse buckets, translating whatever exact Search
  // selection was active into its closest bucket equivalent (so switching
  // into TV Mode doesn't just discard it). exitTVFilterMode() restores the
  // exact Search options/selection and the dropdown.
  // Genre and Year each get their own "page" (tv-genre-grid / tv-year-dial)
  // switched via tvFilterTabs instead of both being stacked and visible at
  // once -- halves how much the filters panel has to scroll through.
  function updateTVFilterTabUI() {
    Array.prototype.forEach.call(els.tvFilterTabs.querySelectorAll(".tv-filter-tab"), function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-tab") === state.tvActiveTab);
    });
    els.tvGenreGrid.hidden = state.tvActiveTab !== "genre";
    els.tvYearDial.hidden = state.tvActiveTab !== "era";
    els.tvCustomPane.hidden = state.tvActiveTab !== "custom";
    els.tvChannelPane.hidden = state.tvActiveTab !== "channel";
  }

  els.tvFilterTabs.addEventListener("click", function (e) {
    var tab = e.target.closest(".tv-filter-tab");
    if (!tab) return;
    var wasChannel = state.tvActiveTab === "channel";
    var nowChannel = tab.getAttribute("data-tab") === "channel";
    state.tvActiveTab = tab.getAttribute("data-tab");
    updateTVFilterTabUI();
    if (nowChannel) {
      tuneChannelMode();
    } else if (wasChannel) {
      // Leaving the shared channel for a regular filter tab -- back to the
      // normal armed/static "tap to play" flow, same as any other tab pick.
      teardownChannelMode();
      armTV();
      history.replaceState(history.state, "", location.pathname + location.search + "#tv");
    }
  });

  function enterTVFilterMode() {
    if (state.tvFilterMode) return;
    state.homeYearBeforeTV = state.year;
    state.homeGenreBeforeTV = state.genre;
    state.homeMvgOnlyBeforeTV = state.mvgOnly;
    state.tvFilterMode = true;
    state.tvYearGranularity = "eras";
    state.year = state.homeYearBeforeTV ? tvEraBucketFor(state.homeYearBeforeTV === YEAR_NONE ? "" : state.homeYearBeforeTV) : "";
    state.genre = state.homeGenreBeforeTV ? (TV_GENRE_MAP[state.homeGenreBeforeTV] || "other") : "";
    // MVG Reels/tooltips are hidden in TV Mode (see below) to keep the panel
    // short -- reset the toggle rather than silently applying a filter the
    // viewer has no way to see or turn off while it's active.
    state.mvgOnly = false;
    els.mvgOnlyToggle.checked = false;
    els.yearFilter.hidden = true;
    els.genreFilter.hidden = true;
    els.mvgOnlyLabel.hidden = true;
    els.mvgOnlyTip.hidden = true;
    els.genreTip.hidden = true;
    // This actually only hides it on desktop (TV_RELOCATE leaves it home
    // in .filters-toggle-row there, where no CSS rule overrides
    // [hidden]). On mobile, TV_RELOCATE deliberately moves it into
    // #filtersRowRight next to Clear filters -- a real, working feature
    // (Create Playlist from the current TV filter's matches) -- and it
    // stays visible there despite this line, because .save-playlist-btn's
    // mobile display:inline-flex rule (styles.css) has no [hidden]
    // override. Don't "fix" that CSS gap without also reworking this.
    els.savePlaylistBtn.hidden = true;
    els.tvFilterTabs.hidden = false;
    els.tvSidePanel.hidden = false;
    state.tvActiveTab = "era";
    updateTVFilterTabUI();
    renderTVYearDial(state.rows);
    renderTVGenreGrid(state.rows);
    renderTVCustomPane();
  }

  function exitTVFilterMode() {
    if (!state.tvFilterMode) return;
    state.tvFilterMode = false;
    state.year = state.homeYearBeforeTV;
    state.genre = state.homeGenreBeforeTV;
    state.mvgOnly = state.homeMvgOnlyBeforeTV;
    els.mvgOnlyToggle.checked = state.mvgOnly;
    els.yearFilter.hidden = false;
    els.tvYearDial.hidden = true;
    els.genreFilter.hidden = false;
    els.tvGenreGrid.hidden = true;
    els.mvgOnlyLabel.hidden = false;
    els.mvgOnlyTip.hidden = false;
    els.genreTip.hidden = false;
    els.savePlaylistBtn.hidden = false;
    els.tvFilterTabs.hidden = true;
    els.tvSidePanel.hidden = true;
    buildYearOptions(state.rows);
    buildGenreOptions(state.rows);
    els.yearFilter.value = state.year;
    els.genreFilter.value = state.genre;
  }

  // Controls that physically relocate from their normal spot in
  // .filters-toggle-row/.filters-row depending on viewport, while TV Mode
  // is open -- real, actual, dedicated space at the new spot, not a
  // duplicate/clone (which would mean two Vote buttons, two 4:3 buttons,
  // etc. to keep in sync everywhere else in the codebase that touches
  // them). `desktop` moves a control into the side panel's own
  // #tvSidePanelControls, below the Genre/Era/Custom/Channel tab content
  // (three rows: country filter + Clear filters; 4:3 + CC grouped tight
  // then Vote; power switch + Report issue -- see the HTML comment above
  // #tvSidePanelControls). `mobile` gives mobile its own separate
  // rearrangement instead: playback controls (enlarged, full-width -- see
  // the max-width:640px block in styles.css) read right after the seek
  // bar, then a small gap, then the power switch gets its own centered row
  // with Vote beside it (#tvMobilePowerRow), then Clear filters and Create
  // Playlist join the country filter's row right below that; Report issue
  // drops to the very end, after Genre/Era/Custom/Channel.
  // Everything else (Favorite/Add to playlist/4:3/widen/fullscreen/CC/
  // share/info) is left at its original home in .tv-toggle-row-right,
  // where it already reads as one line (Widen is hidden outright on
  // mobile via #tvWidenBtn in styles.css -- it only makes sense next to
  // the desktop-sized player). Either desktop/mobile can be null, meaning
  // "leave this one exactly where it already is" for that viewport.
  // Each element's original {parent, nextSibling} is captured once, the
  // first time this ever runs, so putting it back (closeTVModal(), or
  // crossing the mobile breakpoint while TV Mode is still open) is always
  // exact regardless of how many times it's moved.
  var TV_RELOCATE = [
    { id: "countryFilter", desktop: "tvSidePanelRow1", mobile: null },
    { id: "clearFiltersBtn", desktop: "tvSidePanelRow1", mobile: "filtersRowRight" },
    { id: "savePlaylistBtn", desktop: null, mobile: "filtersRowRight" },
    { id: "tvCropBtn", desktop: "tvSidePanelRow2Group", mobile: null },
    { id: "tvCcBtn", desktop: "tvSidePanelRow2Group", mobile: null },
    { id: "tvPowerSwitch", desktop: "tvSidePanelRow3", mobile: "tvMobilePowerRow" },
    { id: "tvVoteBtn", desktop: "tvSidePanelRow2", mobile: "tvMobilePowerRow" },
    { id: "tvReportLink", desktop: "tvSidePanelRow3", mobile: "tvMobileReportSlot" }
  ];
  var tvRelocateHomes = null;
  var tvRelocateCurrentDest = null; // null (home) | "desktop" | "mobile"

  function homeTVRelocate() {
    if (tvRelocateHomes) return;
    tvRelocateHomes = TV_RELOCATE.map(function (r) {
      var el = els[r.id];
      return { el: el, r: r, parent: el.parentNode, nextSibling: el.nextSibling };
    });
  }

  function moveTVRelocateHome() {
    if (!tvRelocateCurrentDest || !tvRelocateHomes) return;
    tvRelocateHomes.forEach(function (h) {
      if (h.nextSibling && h.nextSibling.parentNode === h.parent) h.parent.insertBefore(h.el, h.nextSibling);
      else h.parent.appendChild(h.el);
    });
    tvRelocateCurrentDest = null;
  }

  function moveTVRelocateTo(which) {
    homeTVRelocate();
    if (tvRelocateCurrentDest === which) return;
    moveTVRelocateHome(); // clean slate -- a control with no destination for `which` just stays put
    tvRelocateHomes.forEach(function (h) {
      var destId = h.r[which];
      if (destId) els[destId].appendChild(h.el);
    });
    tvRelocateCurrentDest = which;
  }

  // Called after opening (and on resize while still open) -- decides
  // desktop vs. mobile purely from the current viewport, same breakpoint
  // the side panel's own desktop-vs-stacked CSS uses.
  function applyTVSidePanelControlsLayout() {
    if (els.tvModal.hidden) return;
    moveTVRelocateTo(isMobileViewport() ? "mobile" : "desktop");
  }

  window.addEventListener("resize", function () {
    if (!els.tvModal.hidden) applyTVSidePanelControlsLayout();
  });

  // TV Mode is a lightbox (matching the video lightbox's default size) that
  // bundles the shared filters and the ad banner in with the player, rather
  // than living inline on the page -- opening it borrows #filtersGroup from
  // its normal spot on Home for the duration (harmless: Home isn't
  // interactive behind an open modal anyway) and mirrors the same ad feed
  // the main banner and video lightbox already show (see onTopAdsReady()).
  function openTVModal() {
    if (!els.tvModal.hidden) return;
    closeLightbox();
    closePlaylistPlayer(); // same orphaned-player bug class as closeLightbox() missing this used to cause -- see its own PIP fix earlier this session
    els.tvFiltersSlot.appendChild(els.filtersGroup);
    // Pulled out separately (rather than left nested inside filtersGroup)
    // so it can sit in its own grid column beside the video instead of
    // stacking below it -- see .tv-side-panel-slot in styles.css.
    els.tvSidePanelSlot.appendChild(els.tvSidePanel);
    enterTVFilterMode();
    resetTVMagnetPosition();
    els.tvModal.hidden = false;
    applyTVSidePanelControlsLayout();
    els.tvModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
    // Refined to #tv-channel by tuneChannelMode() once that's actually
    // what's showing -- see the matching call in openLightbox() for why
    // replaceState (not push).
    history.replaceState(history.state, "", location.pathname + location.search + "#tv");
    if (!tvAdController) {
      onTopAdsReady(function (ads) {
        if (els.tvModal.hidden) return;
        tvAdController = renderAdSlideshowInto(els.tvAdPlaceholder, ads, TOP_AD_DEFAULT_SECONDS);
      });
    }
  }

  // Opens the modal and immediately arms it with a random pick from the
  // current filters -- used by the plain "TV Mode" entry points (sidebar,
  // bottom nav), which don't already have a specific video in mind the way
  // a "Play All" button does. Guarded so re-clicking the entry point while
  // already open doesn't interrupt whatever's already armed/playing.
  function openTVModalFresh() {
    if (!els.tvModal.hidden) return;
    openTVModal();
    armTV();
  }

  function closeTVModal() {
    if (els.tvModal.hidden) return;
    // Closing while genuinely fullscreen (Escape, the X button, anything)
    // without this left the Fullscreen API's state dangling on #tvFsRoot
    // even after it (and everything inside it) got hidden/torn down out
    // from under it -- confirmed live: the browser stayed in real
    // fullscreen showing a blank/static view with nothing sensibly
    // rendering in it, and reopening TV Mode afterward inherited that
    // orphaned fullscreen state instead of starting clean. Fire-and-forget
    // (same as els.tvFullscreenBtn's own requestFullscreen() call) --
    // the fullscreenchange handler's own cleanup runs whenever this
    // actually resolves, doesn't need to be awaited here.
    if (document.fullscreenElement === els.tvFsRoot) document.exitFullscreen().catch(function () {});
    if (state.tv.active) teardownTV();
    // Belt-and-suspenders alongside stopArmedStaticNoise()'s own
    // setTVMagnetHum(false) -- suspends the AudioContext outright (not
    // just gain-to-0) so nothing keeps ticking in the background once TV
    // Mode is fully closed.
    setTVMagnetHum(false);
    if (tvMagnetAudioCtx && tvMagnetAudioCtx.state === "running") tvMagnetAudioCtx.suspend().catch(function () {});
    els.videoBox.innerHTML = "";
    state.tvCustomPool = null;
    state.tvCustomPlaylistId = null;
    exitTVFilterMode();
    moveTVRelocateHome(); // before the moves below, or these would get carried into their relocated destination's new parent instead of back to their real homes
    els.filtersGroup.appendChild(els.tvSidePanel); // restore its nesting inside filtersGroup before moving that back
    els.controls.after(els.filtersGroup); // restore to its normal Home position
    els.tvModal.hidden = true;
    unlockBodyScroll();
    if (tvAdController) { tvAdController.stop(); tvAdController = null; }
  }

  function emptyTVMarkup() {
    return '<div class="video-embed-hint"><p>Static on every channel — nothing matches those filters. Loosen one up below and try again.</p></div>';
  }

  // The "channel ready" screen shown once a track is armed but before the
  // viewer presses play -- static/noise standing in for the picked video's
  // thumbnail, title and artist deliberately withheld until they commit to
  // watching, TV-channel-surfing style rather than announcing what's next.
  // No in-screen play button -- the physical power switch (#tvPowerSwitch)
  // is the only way to start playback, matching a real TV's one control.
  function tvStaticMarkup() {
    return '<div class="tv-static-wrap">' +
      '<canvas class="tv-static-noise"></canvas>' +
    "</div>";
  }

  // Holds the current armed-screen noise loop's stop function (see
  // startStaticNoise() below) -- null whenever the armed "channel ready"
  // screen isn't showing. Stopped from every place that removes/replaces
  // it: teardownTV(), ensureTVShell() (swaps in the real player), and
  // armTV() re-arming (which goes through teardownTV() first anyway).
  var stopArmedStaticNoise = null;

  // Fills a <canvas class="tv-static-noise"> with fresh random grayscale
  // pixels -- genuine per-frame randomness, unlike the old approach (one
  // fixed SVG feTurbulence tile sliding around via CSS transform), which
  // read as "a single texture shaking" rather than real static once you
  // looked for more than a second. Rendered at a small backing resolution
  // (see startStaticNoise()) and scaled up via CSS with image-rendering:
  // pixelated, so the chunky pixels themselves read as analog grain
  // instead of blurring into a smooth gradient.
  //
  // `magnet`, when given ({x, y} in this canvas's own pixel space), draws a
  // swirling, color-separated distortion around that point instead of plain
  // gray noise -- the easter-egg magnet's effect (see tvMagnetPosOverCanvas()/
  // #tvMagnetBtn below). True per-pixel noise has no spatial structure to
  // "warp" the way a real CRT's electron beam does, so this fakes the same
  // read (a rainbow vortex fading back to static at the edges) by mapping
  // hue directly to angle/distance/time instead of actually distorting
  // coordinates -- visually equivalent, much cheaper than a real field warp.
  function renderStaticNoiseFrame(canvas, magnet) {
    var ctx = canvas.getContext("2d");
    if (!ctx) return;
    var w = canvas.width, h = canvas.height;
    var imageData = ctx.createImageData(w, h);
    var buf = imageData.data;
    var radius = magnet ? Math.min(w, h) * 0.5 : 0;
    var t = magnet ? Date.now() / 1000 : 0;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = (y * w + x) * 4;
        var dx = magnet ? x - magnet.x : 0;
        var dy = magnet ? y - magnet.y : 0;
        var dist = magnet ? Math.sqrt(dx * dx + dy * dy) : Infinity;
        if (magnet && dist < radius) {
          var falloff = 1 - dist / radius;
          var angle = Math.atan2(dy, dx) + falloff * 7 + t * 2.4;
          var hue = (((angle * 180 / Math.PI) + falloff * 260 + t * 110) % 360 + 360) % 360;
          var light = 0.3 + Math.random() * 0.4 * (0.35 + falloff);
          var rgb = hslToRgb(hue / 360, 0.8, light);
          buf[i] = rgb[0];
          buf[i + 1] = rgb[1];
          buf[i + 2] = rgb[2];
        } else {
          var v = (Math.random() * 256) | 0;
          buf[i] = v;
          buf[i + 1] = v;
          buf[i + 2] = v;
        }
        buf[i + 3] = 255;
      }
    }
    ctx.putImageData(imageData, 0, 0);
  }

  function hslToRgb(h, s, l) {
    if (s === 0) { var g = Math.round(l * 255); return [g, g, g]; }
    function hue2rgb(p, q, tt) {
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    }
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    var p = 2 * l - q;
    return [
      Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
      Math.round(hue2rgb(p, q, h) * 255),
      Math.round(hue2rgb(p, q, h - 1 / 3) * 255)
    ];
  }

  // ~15fps, not 60 -- real analog static has a coarse, chaotic flicker
  // rather than a smooth one, and it's cheap besides (a low-res backing
  // canvas redrawn a handful of times a second, not every frame). Returns
  // a stop function; the caller MUST call it once the canvas is removed
  // or replaced (armTV() re-arming, ensureTVShell() swapping in the real
  // player, showChannelTuningFlash()'s own timeout) -- nothing here can
  // detect that on its own, an interval left running against a detached
  // canvas would just be silent wasted work, not a visible bug, so it's
  // easy to forget. Also drives the magnet easter egg's per-frame check
  // (tvMagnetPosOverCanvas()) -- any static canvas, armed screen or tuning
  // flash alike, responds if the magnet happens to be sitting over it.
  function startStaticNoise(canvas) {
    canvas.width = 120;
    canvas.height = 90;
    function tick() {
      var magnet = tvMagnetPosOverCanvas(canvas);
      renderStaticNoiseFrame(canvas, magnet);
      setTVMagnetHum(magnet ? magnet.intensity : 0);
    }
    tick();
    var timer = setInterval(tick, 1000 / 15);
    return function stopStaticNoise() {
      clearInterval(timer);
      setTVMagnetHum(false);
    };
  }

  // ---- TV Mode easter egg: the draggable magnet ---------------------------
  // No label, no hint (see #tvMagnetBtn's aria-label="?" in index.html) --
  // drag it over the static/"channel ready" screen and it visually distorts
  // like a real magnet held against a CRT (renderStaticNoiseFrame() above),
  // plus a low synthesized hum. Position tracking is plain pointer events
  // (not the HTML5 drag-and-drop API, which fights position:absolute +
  // continuous real-time movement over a <canvas>); setPointerCapture keeps
  // move/up events firing on the button itself even once the pointer leaves
  // its bounds mid-drag.
  var tvMagnetDrag = null;

  function resetTVMagnetPosition() {
    els.tvMagnetBtn.style.left = "";
    els.tvMagnetBtn.style.top = "";
    els.tvMagnetBtn.style.right = "";
    els.tvMagnetBtn.style.bottom = "";
  }

  els.tvMagnetBtn.addEventListener("pointerdown", function (e) {
    e.preventDefault();
    var rect = els.tvMagnetBtn.getBoundingClientRect();
    tvMagnetDrag = { offsetX: e.clientX - rect.left, offsetY: e.clientY - rect.top };
    els.tvMagnetBtn.setPointerCapture(e.pointerId);
  });

  els.tvMagnetBtn.addEventListener("pointermove", function (e) {
    if (!tvMagnetDrag) return;
    // position:fixed -- clamp against the viewport (or the fullscreen
    // element's own bounds once fullscreen, same rect either way since
    // getBoundingClientRect() on a fullscreened element reports 0,0 to its
    // full size) rather than any particular ancestor, matching "drag it
    // anywhere across the page," not just within the video screen.
    var bounds = els.tvFsRoot.getBoundingClientRect();
    var w = els.tvMagnetBtn.offsetWidth, h = els.tvMagnetBtn.offsetHeight;
    var left = e.clientX - tvMagnetDrag.offsetX;
    var top = e.clientY - tvMagnetDrag.offsetY;
    left = Math.max(bounds.left, Math.min(left, bounds.right - w));
    top = Math.max(bounds.top, Math.min(top, bounds.bottom - h));
    els.tvMagnetBtn.style.left = left + "px";
    els.tvMagnetBtn.style.top = top + "px";
    els.tvMagnetBtn.style.right = "auto";
    els.tvMagnetBtn.style.bottom = "auto";
  });

  function endTVMagnetDrag(e) {
    tvMagnetDrag = null;
    try { els.tvMagnetBtn.releasePointerCapture(e.pointerId); } catch (err) {}
  }
  els.tvMagnetBtn.addEventListener("pointerup", endTVMagnetDrag);
  els.tvMagnetBtn.addEventListener("pointercancel", endTVMagnetDrag);

  // Checked every static-noise tick (see startStaticNoise() above), not just
  // while actively dragging -- letting go of the magnet directly on top of
  // the static should keep the effect running, same as a real magnet just
  // resting there. Returns null if the magnet's center isn't over this
  // particular canvas right now, otherwise {x, y} (canvas-local pixel
  // coordinates, in the canvas's own small 120x90 backing resolution --
  // where the visual swirl centers) and `intensity` (0..1, how close the
  // magnet is to the screen's own center vs its edge -- 1 dead center,
  // fading to 0 approaching the edge) -- the hum's volume follows this,
  // see setTVMagnetHum() below.
  function tvMagnetPosOverCanvas(canvas) {
    if (!canvas || !canvas.isConnected || els.tvMagnetBtn.hidden || els.tvModal.hidden) return null;
    var magRect = els.tvMagnetBtn.getBoundingClientRect();
    var canRect = canvas.getBoundingClientRect();
    if (!canRect.width || !canRect.height) return null;
    var mcx = magRect.left + magRect.width / 2;
    var mcy = magRect.top + magRect.height / 2;
    if (mcx < canRect.left || mcx > canRect.right || mcy < canRect.top || mcy > canRect.bottom) return null;
    var x = (mcx - canRect.left) / canRect.width * canvas.width;
    var y = (mcy - canRect.top) / canRect.height * canvas.height;
    var distFromCenter = Math.sqrt(Math.pow(x - canvas.width / 2, 2) + Math.pow(y - canvas.height / 2, 2));
    var maxDist = Math.min(canvas.width, canvas.height) / 2;
    return { x: x, y: y, intensity: Math.max(0, 1 - distFromCenter / maxDist) };
  }

  // Synthesized, not a sound file -- a low sawtooth with a slow LFO wobble
  // on its frequency, the closest cheap approximation of the buzzing hum a
  // real magnet induces in a CRT's coils. Built lazily on first use (a
  // user gesture -- dragging the magnet -- so autoplay-policy-safe) and
  // just gained up/down afterward rather than recreated each time.
  // `intensity` (0..1, see tvMagnetPosOverCanvas() above) scales the
  // volume continuously -- loudest with the magnet centered on the screen,
  // fading out as it's dragged toward the edge, silent once it's off the
  // static entirely.
  var tvMagnetAudioCtx = null, tvMagnetOsc = null, tvMagnetGain = null;
  var TV_MAGNET_MAX_GAIN = 0.05;

  function setTVMagnetHum(intensity) {
    intensity = Math.max(0, Math.min(1, intensity || 0));
    if (intensity > 0 && !tvMagnetAudioCtx) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      tvMagnetAudioCtx = new Ctx();
      tvMagnetOsc = tvMagnetAudioCtx.createOscillator();
      tvMagnetOsc.type = "sawtooth";
      tvMagnetOsc.frequency.value = 55;
      var lfo = tvMagnetAudioCtx.createOscillator();
      lfo.frequency.value = 6;
      var lfoGain = tvMagnetAudioCtx.createGain();
      lfoGain.gain.value = 4;
      lfo.connect(lfoGain);
      lfoGain.connect(tvMagnetOsc.frequency);
      lfo.start();
      tvMagnetGain = tvMagnetAudioCtx.createGain();
      tvMagnetGain.gain.value = 0;
      tvMagnetOsc.connect(tvMagnetGain);
      tvMagnetGain.connect(tvMagnetAudioCtx.destination);
      tvMagnetOsc.start();
    }
    if (!tvMagnetAudioCtx) return;
    if (intensity > 0 && tvMagnetAudioCtx.state === "suspended") tvMagnetAudioCtx.resume();
    var now = tvMagnetAudioCtx.currentTime;
    tvMagnetGain.gain.cancelScheduledValues(now);
    tvMagnetGain.gain.linearRampToValueAtTime(intensity * TV_MAGNET_MAX_GAIN, now + 0.12);
  }

  function shuffle(arr) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = a[i]; a[i] = a[j]; a[j] = tmp;
    }
    return a;
  }

  // Slot quotas by real submission age (createdAt), not rowNum rank --
  // protects Latest Submissions from being wall-to-wall a single huge bulk
  // import (the same class of problem the word cloud has, see cloud.js's
  // LATEST_POOL comment) while matching real calendar-week recency.
  var LATEST_AGE_BUCKETS = [
    { maxDays: 7, share: 0.40 },
    { maxDays: 14, share: 0.30 },
    { maxDays: 21, share: 0.20 },
    { maxDays: 42, share: 0.10 }
  ];

  function daysOld(row) {
    if (!row.createdAt) return null;
    return (Date.now() - row.createdAt) / 86400000;
  }

  // Buckets candidates by real age into the weekly tiers above, each with an
  // explicit slot quota (share * count), uniformly shuffled within itself --
  // age controls how many slots come from around how recent, nothing more.
  // Anything older than the oldest tier, or missing createdAt entirely
  // (older/imported entries that pre-date timestamp tracking), falls into a
  // residual pool used only to backfill shortfalls, so the strip still
  // reads as "mostly recent, but always a mix of everything else" even
  // before real age data exists for the whole catalog.
  function ageBucketSample(candidates, count) {
    var buckets = LATEST_AGE_BUCKETS.map(function () { return []; });
    candidates.forEach(function (row) {
      var age = daysOld(row);
      if (age == null) return;
      for (var i = 0; i < LATEST_AGE_BUCKETS.length; i++) {
        if (age <= LATEST_AGE_BUCKETS[i].maxDays) { buckets[i].push(row); break; }
      }
    });

    var picked = [];
    var pickedSet = {};
    function takeFrom(list, n) {
      var pool = shuffle(list);
      for (var i = 0; i < pool.length && n > 0; i++) {
        var row = pool[i];
        if (pickedSet[row.rowNum]) continue;
        picked.push(row);
        pickedSet[row.rowNum] = true;
        n--;
      }
    }

    LATEST_AGE_BUCKETS.forEach(function (bucket, i) {
      takeFrom(buckets[i], Math.round(count * bucket.share));
    });

    if (picked.length < count) {
      var everyoneElse = candidates.filter(function (row) { return !pickedSet[row.rowNum]; });
      takeFrom(everyoneElse, count - picked.length);
    }

    return picked.slice(0, count);
  }

  var ytApiReady = false;
  var ytApiCallbacks = [];
  function loadYouTubeAPI(cb) {
    if (ytApiReady) { cb(); return; }
    ytApiCallbacks.push(cb);
    if (ytApiCallbacks.length > 1) return;
    window.onYouTubeIframeAPIReady = function () {
      ytApiReady = true;
      ytApiCallbacks.forEach(function (fn) { fn(); });
      ytApiCallbacks = [];
    };
    var tag = document.createElement("script");
    tag.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(tag);
  }

  // Force landscape while a YouTube player (TV Mode or the lightbox) is
  // fullscreen. The Fullscreen API bubbles up from the player's iframe to
  // this top document even though the iframe itself is cross-origin, so we
  // can react to it here. Screen Orientation lock only works on Chrome/
  // Android (incl. this app's TWA wrapper) and silently no-ops elsewhere
  // (e.g. iOS Safari, which has no lock API and just follows device rotation).
  document.addEventListener("fullscreenchange", function () {
    var el = document.fullscreenElement;
    var isOurPlayer = el && (els.videoBox.contains(el) || els.lightbox.contains(el));
    if (!screen.orientation || !screen.orientation.lock) return;
    if (isOurPlayer) {
      screen.orientation.lock("landscape").catch(function () {});
    } else if (screen.orientation.unlock) {
      screen.orientation.unlock();
    }
  });

  // Separate listener (rather than folding into the orientation one above)
  // since that one bails out early on browsers with no Orientation Lock
  // API -- this needs to run everywhere. Shows/hides the fullscreen HUD
  // and resets the 4:3/16:9 choice back to its 16:9 default on exit, same
  // "starts fresh next time" reasoning as not persisting it at all.
  document.addEventListener("fullscreenchange", function () {
    var el = document.fullscreenElement;
    var hud = document.getElementById("tvFsHud");
    var frame = els.videoBox.querySelector(".video-embed-frame");
    if (el && el === els.tvFsRoot) {
      if (hud) hud.hidden = false;
      showTVFsHud();
      // The windowed "Crop to 4:3" toggle (applyTVCrop()/state.tv.crop) is
      // a completely separate mechanism from fullscreen's own 4:3 state
      // (tv-fs-4-3) -- confirmed live that leaving .is-crop-4-3 on while
      // entering fullscreen combines badly: its own transform:
      // translateX(-50%) still applies (transform isn't reset by our
      // fullscreen rules, and left/right don't apply to position:static
      // so they don't cancel it out), shifting the iframe half its own
      // width off-screen -- half the video visible, the other half a
      // blank black gap. Suspended for the duration of fullscreen;
      // restored on exit below if it was on.
      if (frame) frame.classList.remove("is-crop-4-3");
    } else {
      stopTVFsHudAutoHide();
      if (hud) { hud.hidden = true; hud.classList.remove("is-hidden"); }
      els.tvFsRoot.classList.remove("tv-fs-4-3");
      var cropBtn = document.getElementById("tvFsCropBtn");
      if (cropBtn) cropBtn.classList.remove("is-active");
      state.tv.fullscreenAspect = "16:9";
      if (frame && state.tv.crop) frame.classList.add("is-crop-4-3");
    }
  });

  // The logo lives inside this template (rebuilt fresh on every provider
  // switch/fresh player create, see loadTVTrack()/loadChannelTrackAt())
  // rather than being cached in `els` the way most elements are -- a
  // cached reference would go stale the instant this innerHTML gets
  // replaced. Looked up fresh via document.getElementById wherever
  // needed instead. Same-provider track reuse (loadVideoById/loadVideo)
  // never touches this innerHTML at all, so it persists untouched across
  // those.
  // tvOsdMute/tvOsdVolume are the classic TV-remote on-screen-display
  // indicators (see showTVMuteOsd()/showTVVolumeOsd() below); tvFsHud is
  // the minimal auto-hiding control bar shown only while #tvFsRoot is the
  // fullscreen element (see els.tvFullscreenBtn's click handler and the
  // fullscreenchange listener) -- its buttons are wired via a
  // single delegated listener on els.videoBox (see below) rather than
  // per-element listeners, since this whole block gets torn down and
  // rebuilt on every provider switch.
  var TV_PLAYER_TARGET_INNER_HTML = '<div id="tvPlayerTarget"></div>' +
    '<img class="tv-channel-logo" id="tvChannelLogo" src="icons/icon-192.png" alt="">' +
    '<div class="tv-osd tv-osd-mute" id="tvOsdMute" hidden>MUTE</div>' +
    '<div class="tv-osd tv-osd-volume" id="tvOsdVolume" hidden>' +
      '<div class="tv-osd-volume-label">VOLUME</div>' +
      '<div class="tv-osd-volume-bar"><div class="tv-osd-volume-fill" id="tvOsdVolumeFill"></div></div>' +
    "</div>" +
    '<div class="tv-fs-hud" id="tvFsHud" hidden>' +
      '<div class="tv-fs-hud-row">' +
        '<button type="button" class="tv-fs-hud-btn" id="tvFsPrevBtn" aria-label="Previous" title="Previous"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4" y="5" width="3" height="14" rx="1"/><path d="M18 5 8 12l10 7V5Z"/></svg></button>' +
        '<button type="button" class="tv-fs-hud-btn" id="tvFsPlayPauseBtn" aria-label="Pause" title="Pause"></button>' +
        '<button type="button" class="tv-fs-hud-btn" id="tvFsSkipBtn" aria-label="Next" title="Next"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5l10 7-10 7V5Z"/><rect x="17" y="5" width="3" height="14" rx="1"/></svg></button>' +
        '<button type="button" class="tv-fs-hud-btn" id="tvFsMuteBtn" aria-label="Mute" title="Mute"></button>' +
        '<input type="range" class="tv-fs-hud-volume" id="tvFsVolumeSlider" min="0" max="100" value="100" aria-label="Volume">' +
        '<span class="tv-fs-hud-spacer"></span>' +
        '<button type="button" class="tv-fs-hud-btn tv-fs-hud-aspect" id="tvFsCropBtn" aria-label="Toggle 4:3" title="Toggle 4:3">4:3</button>' +
        '<button type="button" class="tv-fs-hud-btn" id="tvFsExitBtn" aria-label="Exit fullscreen" title="Exit fullscreen">⤡</button>' +
      "</div>" +
    "</div>";
  var TV_PLAYER_TARGET_HTML = '<div class="video-embed-frame">' + TV_PLAYER_TARGET_INNER_HTML + '</div>';

  // No title bar -- the YouTube player itself already shows the video's
  // title, so a duplicate label above it was redundant. Skip/Report
  // issue/Exit now live in .filters-toggle-row instead (see
  // playArmedTV()/startTVMode()/teardownTV() for their show/hide).
  function ensureTVShell() {
    if (state.tv.shellBuilt) return;
    if (stopArmedStaticNoise) { stopArmedStaticNoise(); stopArmedStaticNoise = null; }
    els.videoBox.innerHTML = TV_PLAYER_TARGET_HTML;
    state.tv.shellBuilt = true;
    applyTVCrop();
    applyTVSize();
  }

  // Same visual-only crop as the lightbox player's applyLightboxCrop() --
  // see that function's comment. Persisted separately (TV_CROP_KEY) since
  // TV Mode and the video-detail lightbox are used differently enough that
  // forcing one preference onto the other would surprise people.
  function applyTVCrop() {
    var frame = els.videoBox.querySelector(".video-embed-frame");
    var isCropped = !!state.tv.crop;
    if (frame) frame.classList.toggle("is-crop-4-3", isCropped);
    els.tvCropBtn.classList.toggle("is-active", isCropped);
    els.tvCropBtn.title = isCropped ? "Restore 16:9" : "Crop to 4:3";
    // A 4:3<->16:9 switch reshapes/resizes the whole panel -- if the
    // viewer had scrolled down (e.g. deep into the side panel's Genre
    // list), snap back to the top so the video is what they land on,
    // not wherever they happened to be scrolled to.
    if (els.tvPanel) els.tvPanel.scrollTop = 0;
  }

  // Same widen/shrink toggle as the video-detail lightbox's
  // applyLightboxSize() -- toggles .size-large on TV Mode's own panel
  // (els.tvPanel), which is the same .lightbox-panel shape, so it picks
  // up that existing CSS rule for free.
  function applyTVSize() {
    var isLarge = state.tv.size === "large";
    if (els.tvPanel) els.tvPanel.classList.toggle("size-large", isLarge);
    els.tvWidenBtn.textContent = isLarge ? "⤡" : "⤢";
    els.tvWidenBtn.title = isLarge ? "Shrink player" : "Widen player";
    // Same "keep the video front and center" reasoning as applyTVCrop()
    // above -- big<->small also reshapes the whole panel.
    if (els.tvPanel) els.tvPanel.scrollTop = 0;
  }

  // ---- Fullscreen mode (our own overlaid, auto-hiding controls) ---------
  // requestFullscreen() targets #tvFsRoot (not the bare iframe, which is
  // what double-clicking the underlying YouTube/Vimeo player would
  // trigger natively, and not just .video-embed-frame either) -- #tvFsRoot
  // wraps both the video frame (which already contains #tvFsHud, see
  // TV_PLAYER_TARGET_INNER_HTML) AND #tvSidePanelSlot, so the side panel
  // can also come along for the 4:3 fullscreen mode (see styles.css).
  els.tvFullscreenBtn.addEventListener("click", function () {
    if (els.tvFsRoot.requestFullscreen) els.tvFsRoot.requestFullscreen().catch(function () {});
  });

  var tvFsHudHideTimer = null;
  var TV_FS_HUD_HIDE_MS = 3000;

  // YouTube-style: visible on entry/activity, fades after a pause. Only
  // ever called while actually fullscreen (see the fullscreenchange
  // listener and the activity listeners below), so there's no separate
  // "are we fullscreen" guard needed here.
  function showTVFsHud() {
    var hud = document.getElementById("tvFsHud");
    if (hud) hud.classList.remove("is-hidden");
    if (tvFsHudHideTimer) clearTimeout(tvFsHudHideTimer);
    tvFsHudHideTimer = setTimeout(function () {
      tvFsHudHideTimer = null;
      var el = document.getElementById("tvFsHud");
      if (el) el.classList.add("is-hidden");
    }, TV_FS_HUD_HIDE_MS);
  }

  function stopTVFsHudAutoHide() {
    if (tvFsHudHideTimer) { clearTimeout(tvFsHudHideTimer); tvFsHudHideTimer = null; }
  }

  // Deliberately separate from state.tv.crop/applyTVCrop() above -- that's
  // a windowed-mode "zoom in and clip the sides to fill a 4:3 box" effect;
  // this is a fullscreen-only "shrink the video to fit inside a 4:3 box,
  // pillarboxed with the brand gradient" effect. Different visual result,
  // different context, so kept as its own state rather than overloading
  // one flag for both (see .tv-fs-4-3 in styles.css for the actual CSS).
  function toggleTVFullscreenAspect() {
    state.tv.fullscreenAspect = state.tv.fullscreenAspect === "4:3" ? "16:9" : "4:3";
    var isFourThree = state.tv.fullscreenAspect === "4:3";
    els.tvFsRoot.classList.toggle("tv-fs-4-3", isFourThree);
    var btn = document.getElementById("tvFsCropBtn");
    if (btn) btn.classList.toggle("is-active", isFourThree);
  }

  // Single delegated listener rather than per-button ones -- #tvFsHud's
  // whole subtree gets rebuilt on every provider switch (same reasoning
  // as tvChannelLogo), so per-element listeners would need re-attaching
  // every time; delegating to els.videoBox (never itself replaced) means
  // they just keep working across rebuilds for free.
  els.videoBox.addEventListener("click", function (e) {
    if (e.target.closest("#tvFsPlayPauseBtn")) { setTVPlaying(!state.tv.isPlaying); showTVFsHud(); return; }
    if (e.target.closest("#tvFsMuteBtn")) { setTVMuted(!state.tv.isMuted); showTVFsHud(); return; }
    if (e.target.closest("#tvFsPrevBtn")) { previousTV(); showTVFsHud(); return; }
    if (e.target.closest("#tvFsSkipBtn")) { advanceTV(); showTVFsHud(); return; }
    if (e.target.closest("#tvFsCropBtn")) { toggleTVFullscreenAspect(); showTVFsHud(); return; }
    if (e.target.closest("#tvFsExitBtn")) { if (document.fullscreenElement) document.exitFullscreen(); return; }
  });
  els.videoBox.addEventListener("input", function (e) {
    if (e.target.id === "tvFsVolumeSlider") setTVVolume(parseInt(e.target.value, 10));
  });
  els.videoBox.addEventListener("mousemove", function () {
    if (document.fullscreenElement) showTVFsHud();
  });
  els.videoBox.addEventListener("touchstart", function () {
    if (document.fullscreenElement) showTVFsHud();
  }, { passive: true });

  // startPaused: when set, the new track loads cued (first frame, not
  // playing) instead of autoplaying -- used when filters change mid-track
  // to preserve whatever play/pause state the viewer was already in (see
  // refreshTVPoolIfActive). Skipping/advancing/starting fresh always play,
  // as before.
  // Reuses the lightbox's own tag-row/credits/description markup and
  // classes (creditsHtml(), categoryTagClass()) so the info panel looks
  // consistent with the full entry view, without actually opening a second
  // lightbox on top of TV Mode (which would tear down playback -- see
  // openLightbox()).
  function tvInfoMarkup(row) {
    var sub = row.artist ? '<p class="tv-info-subtitle">' + escapeHtml(row.artist) + "</p>" : "";
    var tagHtml = row.category ? '<span class="tag ' + categoryTagClass(row.category) + '">' + escapeHtml(row.category) + "</span>" : "";
    var genreTags = (row.genres || []).map(function (g) {
      return '<span class="tag tag-default">' + escapeHtml(g) + "</span>";
    }).join("");
    var descHtml = row.description
      ? '<p class="lightbox-desc">' + escapeHtml(row.description) + "</p>"
      : '<p class="lightbox-desc placeholder">No writeup yet.</p>';
    return '<h3 class="tv-info-title">' + escapeHtml(row.song || "(untitled)") + "</h3>" +
      sub +
      '<div class="lightbox-tag-row">' + tagHtml + genreTags + "</div>" +
      creditsHtml(row) +
      descHtml;
  }

  // Keeps the report link, favorite state, admin edit/delete visibility,
  // and info panel content in sync with whatever's actually loaded --
  // called every time the track changes (loadTVTrack is the one place all
  // of armTV/playArmedTV/advanceTV/refreshTVPoolIfActive funnel through).
  function updateTVTrackDetails(row) {
    els.tvReportLink.href = reportFormUrl(row);
    els.tvReportLink.setAttribute("data-rownum", row.rowNum);
    var fav = isFavorite(row.rowNum);
    els.tvFavBtn.classList.toggle("is-active", fav);
    els.tvFavBtn.textContent = fav ? "♥" : "♡";
    els.tvAdminEditBtn.hidden = !adminUiActive();
    els.tvAdminDeleteBtn.hidden = !adminUiActive();
    els.tvAdminCoverBtn.hidden = !adminUiActive();
    els.tvInfoPanel.innerHTML = tvInfoMarkup(row);
  }

  // Reuses the existing player in place (loadVideoById/loadVideo) when the
  // next track is the SAME provider as what's already loaded -- avoids a
  // visible player teardown/rebuild on every skip. A provider switch (a
  // YouTube track followed by a Vimeo one, or vice versa) can't reuse the
  // other SDK's player, so it tears down and rebuilds the target div fresh.
  // Gives up after this many tracks in a row fail to play. Also capped at
  // the queue's own length, so a short queue of only blocked videos stops
  // instead of reloading them forever.
  var TV_MAX_CONSECUTIVE_FAILURES = 8;
  var tvFailTimer = null;

  // Skips an unplayable track. Deferred and de-duplicated because one bad
  // Vimeo video can report twice (a rejected loadVideo() and an "error"
  // event), which would otherwise skip two tracks.
  function tvTrackFailed(code) {
    if (!state.tv.active || tvFailTimer) return;
    var seq = state.tv.loadSeq;
    tvFailTimer = setTimeout(function () {
      tvFailTimer = null;
      if (!state.tv.active || state.tv.loadSeq !== seq) return;
      state.tv.failCount = (state.tv.failCount || 0) + 1;
      if (code === YT_ERROR_NO_REFERRER || state.tv.failCount >= Math.min(TV_MAX_CONSECUTIVE_FAILURES, state.tv.queue.length)) {
        showTVPlaybackProblem(code, state.tv.queue[state.tv.index]);
        return;
      }
      advanceTV();
    }, 250);
  }

  function showTVPlaybackProblem(code, row) {
    var url = row && (row.youtube || row.vimeo);
    teardownTV();
    state.tv.failCount = 0;
    els.videoBox.innerHTML = '<div class="video-embed-hint"><p>' +
      (code === YT_ERROR_NO_REFERRER
        ? "YouTube refused to play here because this browser is hiding which site the video is on. A privacy extension or strict tracking setting usually causes this. Allow themusicvideoguy.com and try again."
        : "These videos can't be played outside YouTube or Vimeo. Try different filters, or switch the TV back on for another go.") +
      "</p>" +
      (url ? '<a class="lightbox-fallback-link" href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">Watch this one at the source</a>' : "") +
      "</div>";
    if (state.tvActiveTab === "channel") return;
    // Queue is still loaded -- the power switch retries from here.
    state.tv.active = true;
    els.tvPowerSwitch.hidden = false;
    updateTVPowerSwitch(false);
  }

  function loadTVTrack(row, startPaused) {
    state.tv.loadSeq = (state.tv.loadSeq || 0) + 1;
    // Same brief static/tuning flash loadChannelTrackAt() shows on every
    // Channel track change -- deferred a tick for the same reason: this
    // function can still synchronously rebuild .video-embed-frame's
    // innerHTML further down (provider switch/fresh player create),
    // which would otherwise wipe the flash the instant it's appended.
    // Covers advanceTV()/previousTV() (skip/previous), playArmedTV()
    // (first play), and refreshTVPoolIfActive() (era/genre/custom filter
    // changes) -- every one of them funnels through here.
    setTimeout(showChannelTuningFlash, 0);
    var ref = getRowVideoRef(row);
    if (!ref) {
      advanceTV();
      return;
    }
    updateTVTrackDetails(row);

    if (state.tv.player && state.tv.playerProvider === ref.provider && ref.provider === "youtube" && state.tv.player.loadVideoById) {
      if (startPaused && state.tv.player.cueVideoById) {
        state.tv.player.cueVideoById(ref.id);
      } else {
        state.tv.player.loadVideoById(ref.id);
      }
      applyTVPlaybackState(state.tv.player, "youtube", !startPaused);
      return;
    }
    if (state.tv.player && state.tv.playerProvider === ref.provider && ref.provider === "vimeo" && state.tv.player.loadVideo) {
      state.tv.player.loadVideo(ref.id).then(function () {
        applyTVPlaybackState(state.tv.player, "vimeo", !startPaused);
      }).catch(function () { tvTrackFailed(); });
      return;
    }

    if (state.tv.player && state.tv.player.destroy) {
      try { state.tv.player.destroy(); } catch (e) {}
    }
    state.tv.player = null;
    var frame = els.videoBox.querySelector(".video-embed-frame");
    if (frame) frame.innerHTML = TV_PLAYER_TARGET_INNER_HTML;
    createVideoPlayer("tvPlayerTarget", ref, {
      autoplay: !startPaused,
      controls: false,
      isStale: function () { return !state.tv.active; },
      onEnded: function () { if (state.tv.active) advanceTV(); },
      onError: tvTrackFailed,
      onPlay: function () { state.tv.failCount = 0; },
      onReady: function (player) {
        state.tv.player = player;
        state.tv.playerProvider = ref.provider;
        applyTVPlaybackState(player, ref.provider, !startPaused);
      }
    });
  }

  function advanceTV() {
    state.tv.index++;
    if (state.tv.index >= state.tv.queue.length) {
      state.tv.queue = shuffle(state.tv.queue);
      state.tv.index = 0;
    }
    loadTVTrack(state.tv.queue[state.tv.index]);
  }

  // Steps back within the current shuffle order instead of reshuffling
  // the way wrapping forward past the end does -- "go back to what I
  // was just on" should mean exactly that, not a fresh random pick.
  // Wraps to the last track rather than no-oping at index 0, same
  // "always something to land on" feel as advanceTV()'s own wrap.
  function previousTV() {
    state.tv.index--;
    if (state.tv.index < 0) state.tv.index = state.tv.queue.length - 1;
    loadTVTrack(state.tv.queue[state.tv.index]);
  }

  // ---- Channel Mode -------------------------------------------------------
  // TV Mode's 4th tab: a single shared, synchronized "channel" every visitor
  // watching it sees the same position in, driven entirely by client-side
  // time math against one Firestore doc (`channel/current`) -- no server
  // pushing anything, no Cloud Function advancing an index. Every client
  // independently computes "what's on right now" from a fixed anchor
  // timestamp plus each queue item's cached duration:
  //   elapsed = (now - anchorAt) mod totalDuration
  // then walks the cumulative durations to find which item that falls in
  // and how far into it. Playback then just chains forward via the video
  // player's own onEnded (see loadChannelTrackAt), with a periodic
  // wall-clock resync as a safety net against drift (buffering stalls,
  // background-tab throttling, joining mid-video). Editing the queue
  // (admin's DJ-deck panel) doesn't need to notify anyone -- every tuned-in
  // client is listening to the doc and recomputes/rejumps automatically.
  var CHANNEL_RESYNC_INTERVAL_MS = 20000;
  var CHANNEL_DRIFT_TOLERANCE_SEC = 3;

  // mulberry32 -- tiny deterministic PRNG so "Shuffled" mode's order is
  // identical across every client given the same shuffleSeed, unlike
  // Math.random()-based shuffle() used elsewhere (TV Mode's regular pool
  // shuffle is intentionally per-viewer-random; Channel Mode's can't be).
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function seededShuffle(arr, seed) {
    var rand = mulberry32(seed || 0);
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(rand() * (i + 1));
      var tmp = a[i]; a[i] = a[j]; a[j] = tmp;
    }
    return a;
  }

  // Queue items come in two shapes: catalog-sourced (`{rowNum, duration}`,
  // the original shape) and ad-hoc inserts (`{provider, videoId, title,
  // duration}`, a raw pasted link with no catalog entry at all -- see the
  // admin panel's "Insert a YouTube or Vimeo link"). These three helpers
  // are the one place that distinction is handled, so everything else
  // (scheduling, playback, rendering) can treat any item uniformly.
  function channelItemRef(item) {
    if (!item) return null;
    if (item.provider && item.videoId) return { provider: item.provider, id: item.videoId };
    if (item.rowNum) {
      var row = findRowByNum(item.rowNum);
      return row ? getRowVideoRef(row) : null;
    }
    return null;
  }

  function channelItemTitle(item) {
    if (!item) return "";
    if (item.rowNum) {
      var row = findRowByNum(item.rowNum);
      return row ? ((row.artist ? row.artist + " — " : "") + (row.song || "")) : ("#" + item.rowNum + " (not found)");
    }
    return item.title || "(untitled)";
  }

  function channelItemKey(item) {
    if (!item) return null;
    return item.rowNum ? ("row:" + item.rowNum) : ("adhoc:" + item.provider + ":" + item.videoId);
  }

  // Playable = has a resolvable video ref AND a known duration
  // (unresolved-duration items are skipped from scheduling rather than
  // breaking the whole channel -- see resolveMissingChannelDurations() in
  // the admin panel, which is what fills `duration` in for newly-added items).
  function channelPlayOrder(doc) {
    if (!doc || !doc.items || !doc.items.length) return [];
    var playable = doc.items.filter(function (it) {
      return it.duration > 0 && !!channelItemRef(it);
    });
    return doc.mode === "shuffled" ? seededShuffle(playable, doc.shuffleSeed || 0) : playable;
  }

  // The regular rotation, ignoring any active scheduledInsert overlay (see
  // computeChannelPosition() below) -- kept separate so the admin panel's
  // per-item "plays at" schedule always reflects the underlying queue
  // rotation, which keeps ticking through an interrupt rather than pausing
  // for it (see the comment on activeScheduledInsert()).
  function computeQueueLoopPosition(doc) {
    var order = channelPlayOrder(doc);
    if (!order.length || !doc.anchorAt) return null;
    var total = order.reduce(function (s, it) { return s + it.duration; }, 0);
    if (total <= 0) return null;
    var anchorMs = doc.anchorAt.toMillis ? doc.anchorAt.toMillis() : doc.anchorAt;
    var elapsed = ((Date.now() - anchorMs) / 1000) % total;
    if (elapsed < 0) elapsed += total;
    var acc = 0;
    for (var i = 0; i < order.length; i++) {
      if (elapsed < acc + order[i].duration) return { kind: "queue", order: order, index: i, item: order[i], offsetSec: elapsed - acc };
      acc += order[i].duration;
    }
    return { kind: "queue", order: order, index: 0, item: order[0], offsetSec: 0 };
  }

  // A one-off "cut to this video right now/at this time" override (see the
  // admin panel's "Play immediately" / "At a specific time" insert options)
  // -- deliberately NOT part of `items`/the loop rotation. It's a pure
  // overlay: while it's active, computeChannelPosition() returns it instead
  // of the regular queue position; once its duration elapses, the regular
  // queue resumes wherever the loop's own clock says "now" is (which kept
  // advancing the whole time -- effectively the interrupt "skips ahead"
  // the regular rotation by however long it played, same as a real DJ
  // cutting to something live and then returning to the rotation).
  function activeScheduledInsert(doc) {
    var si = doc && doc.scheduledInsert;
    if (!si || !si.duration) return null;
    var playAtMs = si.playAt && si.playAt.toMillis ? si.playAt.toMillis() : si.playAt;
    var offsetSec = (Date.now() - playAtMs) / 1000;
    if (offsetSec < 0 || offsetSec >= si.duration) return null;
    return {
      kind: "insert",
      item: { provider: si.provider, videoId: si.videoId, title: si.title, duration: si.duration },
      offsetSec: offsetSec
    };
  }

  function computeChannelPosition(doc) {
    return activeScheduledInsert(doc) || computeQueueLoopPosition(doc);
  }

  function updateTVChannelStatus(text) {
    if (els.tvChannelStatus) els.tvChannelStatus.textContent = text;
  }

  function clearChannelResyncTimer() {
    if (state.channel.resyncTimer) { clearInterval(state.channel.resyncTimer); state.channel.resyncTimer = null; }
  }

  // ---- Live favicon + tab title (Channel Mode) -----------------------------
  // Pulses a small "on air" dot onto the tab's actual favicon (canvas-
  // composited over the real site icon, not swapped for a generic dot) so
  // a backgrounded tab still signals "something's playing" -- plus a
  // blinking 🔴 title prefix for the same reason. Both revert the instant
  // Channel Mode is left.
  var faviconPulseTimer = null;
  var faviconBaseImg = null;
  var faviconBright = true;
  var DEFAULT_FAVICON_HREF = "icons/icon-192.png";

  function faviconLinkEl() {
    return document.querySelector('link[rel="icon"]');
  }

  function drawLiveFaviconFrame(bright) {
    var size = 48;
    var canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    var ctx = canvas.getContext("2d");
    ctx.drawImage(faviconBaseImg, 0, 0, size, size);
    var r = size * 0.19, cx = size - r - 2, cy = size - r - 2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = bright ? "#ff2d2d" : "#7a0000";
    ctx.fill();
    ctx.lineWidth = size * 0.05;
    ctx.strokeStyle = "#000";
    ctx.stroke();
    return canvas.toDataURL("image/png");
  }

  function tickLiveFavicon() {
    var link = faviconLinkEl();
    if (!link || !faviconBaseImg) return;
    faviconBright = !faviconBright;
    link.href = drawLiveFaviconFrame(faviconBright);
    document.title = (faviconBright ? "🔴 " : "⚫ ") + "LIVE — " + DEFAULT_TITLE;
  }

  function startLiveFavicon() {
    var link = faviconLinkEl();
    if (!link || faviconPulseTimer) return;
    function begin() {
      faviconPulseTimer = setInterval(tickLiveFavicon, 900);
      tickLiveFavicon();
    }
    if (faviconBaseImg) { begin(); return; }
    var img = new Image();
    img.onload = function () { faviconBaseImg = img; begin(); };
    img.src = DEFAULT_FAVICON_HREF;
  }

  function stopLiveFavicon() {
    if (faviconPulseTimer) { clearInterval(faviconPulseTimer); faviconPulseTimer = null; }
    var link = faviconLinkEl();
    if (link) link.href = DEFAULT_FAVICON_HREF;
    document.title = DEFAULT_TITLE;
  }

  // Shows Report/Favorite/Playlist/admin-edit/Info for a real catalog row;
  // an ad-hoc inserted link has none of that (no rowNum to act on), so it
  // just gets a plain title in the info panel and those controls hidden.
  function updateTVChannelTrackDetails(item) {
    if (item.rowNum) {
      var row = findRowByNum(item.rowNum);
      if (row) { updateTVTrackDetails(row); return; }
    }
    els.tvReportLink.hidden = true;
    els.tvFavBtn.hidden = true;
    els.tvVoteBtn.hidden = true;
    els.tvPlaylistBtn.hidden = true;
    els.tvAdminEditBtn.hidden = true;
    els.tvAdminDeleteBtn.hidden = true;
    els.tvAdminCoverBtn.hidden = true;
    els.tvInfoPanel.innerHTML = '<h3 class="tv-info-title">' + escapeHtml(item.title || "(untitled)") + "</h3>";
  }

  // ---- Channel Mode comments -----------------------------------------------
  // Reuses the exact same `comments` collection/rules per-video comments
  // already use (keyed by rowNum) -- Channel Mode is just another place a
  // video with a catalog rowNum can be watched from, not a separate
  // comment thread. Ad-hoc inserted links (no rowNum) have nowhere to key
  // a thread off of, so they just show a note instead.
  function tvChannelCommentsHtml(rowNum) {
    var composer = currentUser
      ? '<form class="comment-form" id="tvChannelCommentForm" data-rownum="' + escapeHtml(rowNum) + '">' +
          '<textarea id="tvChannelCommentInput" rows="2" maxlength="1000" placeholder="Add a comment…" required></textarea>' +
          '<button type="submit" class="submit-form-btn">Post</button>' +
        "</form>"
      : '<p class="comment-signin-note"><button type="button" class="submit-form-btn" id="tvChannelCommentSignInBtn">Sign in with Google</button> to leave a comment.</p>';
    return '<div class="lightbox-comments">' +
      '<h3 class="lightbox-comments-title">Comments</h3>' +
      composer +
      '<div class="comment-list" id="tvChannelCommentList"><p class="comment-empty">Loading comments…</p></div>' +
    "</div>";
  }

  // Comments posted since the current airing began show how far into it
  // they landed instead of a plain relative time -- ordinary
  // formatMsgBoardTime() for anything older (comments left outside Channel
  // Mode, or from a previous airing of the same video).
  function formatChannelCommentTime(date, airingStartedAt) {
    if (airingStartedAt && date.getTime() >= airingStartedAt) {
      return "🔴 " + formatDuration((date.getTime() - airingStartedAt) / 1000) + " into this airing";
    }
    return formatMsgBoardTime(date);
  }

  // Shared by both comment lists (TV channel + lightbox, see
  // renderTVChannelCommentList()/renderCommentList()) -- Restrict/Ban
  // straight from a comment instead of having to go find the same person
  // in the Message Board panel. Same gating as that panel's own Mute/Ban
  // buttons: admin only, never on your own comment. Reuses
  // setMemberRestricted()/setMemberBanned() (Member Management), the same
  // functions the Message Board panel itself now calls -- one
  // implementation, three entry points. State (Restrict vs. Unrestrict,
  // Ban vs. Unban) reads from msgBoardMutedSet/msgBoardBannedSet, kept
  // live by startMsgBoardModListeners() -- called here too (idempotent)
  // so those sets are populated even if the admin never opened the
  // Message Board panel this session.
  function commentModButtonsHtml(d) {
    if (!adminUiActive() || !d.authorUid || d.authorUid === currentUser.uid) return "";
    startMsgBoardModListeners();
    var isMuted = !!msgBoardMutedSet[d.authorUid];
    var isBanned = !!msgBoardBannedSet[d.authorUid];
    var nameAttr = escapeHtml(d.authorName || "");
    return (
      '<button type="button" class="comment-mod-btn' + (isMuted ? " is-active" : "") + '" data-mod-restrict-uid="' + escapeHtml(d.authorUid) + '" data-mod-name="' + nameAttr + '">' + (isMuted ? "Unrestrict" : "Restrict") + "</button>" +
      '<button type="button" class="comment-mod-btn comment-mod-btn-danger' + (isBanned ? " is-active" : "") + '" data-mod-ban-uid="' + escapeHtml(d.authorUid) + '" data-mod-name="' + nameAttr + '">' + (isBanned ? "Unban" : "Ban") + "</button>"
    );
  }

  function renderTVChannelCommentList(docs, airingStartedAt) {
    var listEl = document.getElementById("tvChannelCommentList");
    if (!listEl) return; // switched tracks/tabs while this snapshot was in flight
    if (!docs.length) {
      listEl.innerHTML = '<p class="comment-empty">No comments yet — be the first.</p>';
      return;
    }
    listEl.innerHTML = docs.map(function (doc) {
      var d = doc.data();
      var when = d.createdAt && d.createdAt.toDate ? formatChannelCommentTime(d.createdAt.toDate(), airingStartedAt) : "";
      var deleteBtn = adminUiActive()
        ? '<button type="button" class="comment-delete-btn" data-commentid="' + doc.id + '" aria-label="Delete comment" title="Delete comment">' + ICON_TRASH + "</button>"
        : "";
      return '<div class="comment-item">' +
        '<div class="comment-item-meta">' +
          '<span class="comment-item-author">' + escapeHtml(d.authorName || "Anonymous") + "</span>" +
          '<span class="comment-item-time">' + escapeHtml(when) + "</span>" +
          '<span class="comment-item-actions">' + commentModButtonsHtml(d) + deleteBtn + "</span>" +
        "</div>" +
        '<div class="comment-item-text">' + escapeHtml(d.text || "") + "</div>" +
      "</div>";
    }).join("");
  }

  function startTVChannelCommentsListener(rowNum, airingStartedAt) {
    if (state.channel.commentsUnsub) { state.channel.commentsUnsub(); state.channel.commentsUnsub = null; }
    state.channel.commentsUnsub = db.collection("comments").where("rowNum", "==", rowNum).orderBy("createdAt", "asc").limit(200)
      .onSnapshot(function (snap) {
        renderTVChannelCommentList(snap.docs, airingStartedAt);
      }, function (err) {
        console.error("Channel comments listener failed:", err);
        var listEl = document.getElementById("tvChannelCommentList");
        if (listEl) listEl.innerHTML = '<p class="comment-empty">Couldn\'t load comments.</p>';
      });
  }

  function stopTVChannelComments() {
    if (state.channel.commentsUnsub) { state.channel.commentsUnsub(); state.channel.commentsUnsub = null; }
  }

  // Called every time Channel Mode's now-playing item changes -- swaps the
  // comment thread to match, or shows a note for ad-hoc links with no
  // rowNum to thread comments off of.
  function updateTVChannelComments(item, airingStartedAt) {
    if (!els.tvChannelComments) return;
    stopTVChannelComments();
    if (!item.rowNum) {
      els.tvChannelComments.innerHTML = '<p class="comment-empty">Comments aren\'t available for inserted links.</p>';
      return;
    }
    els.tvChannelComments.innerHTML = tvChannelCommentsHtml(item.rowNum);
    startTVChannelCommentsListener(item.rowNum, airingStartedAt);
  }

  els.tvModal.addEventListener("click", function (e) {
    if (e.target.closest("#tvChannelCommentSignInBtn")) {
      auth.signInWithPopup(googleProvider).catch(function (err) {
        console.error("Sign-in failed:", err);
      });
      return;
    }
    var deleteBtn = e.target.closest("#tvChannelComments .comment-delete-btn");
    if (deleteBtn) {
      if (!window.confirm("Delete this comment?")) return;
      var tvDeleteCommentId = deleteBtn.getAttribute("data-commentid");
      db.collection("comments").doc(tvDeleteCommentId).delete().then(function () {
        logAdminAction("delete-comment", "comment " + tvDeleteCommentId);
      }).catch(function (err) {
        console.error("Deleting comment failed:", err);
        alert("Couldn't delete that comment -- please try again.");
      });
      return;
    }
    var restrictBtn = e.target.closest("#tvChannelComments [data-mod-restrict-uid]");
    if (restrictBtn) {
      var rUid = restrictBtn.getAttribute("data-mod-restrict-uid");
      setMemberRestricted(rUid, restrictBtn.getAttribute("data-mod-name"), !msgBoardMutedSet[rUid]);
      return;
    }
    var banBtn = e.target.closest("#tvChannelComments [data-mod-ban-uid]");
    if (banBtn) {
      var bUid = banBtn.getAttribute("data-mod-ban-uid");
      setMemberBanned(bUid, banBtn.getAttribute("data-mod-name"), !msgBoardBannedSet[bUid]);
    }
  });

  els.tvModal.addEventListener("submit", function (e) {
    var form = e.target.closest("#tvChannelCommentForm");
    if (!form) return;
    e.preventDefault();
    if (!currentUser) return;
    var input = document.getElementById("tvChannelCommentInput");
    var text = input.value.trim();
    if (!text) return;
    var btn = form.querySelector("button");
    btn.disabled = true;
    db.collection("comments").add({
      rowNum: form.getAttribute("data-rownum"),
      text: text,
      authorUid: currentUser.uid,
      authorName: currentUser.displayName || currentUser.email || "Anonymous",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      input.value = "";
    }).catch(function (err) {
      console.error("Posting comment failed:", err);
      alert("Couldn't post that comment -- please try again.");
    }).finally(function () {
      btn.disabled = false;
    });
  });

  // A brief static/tuning flash over the player -- see the .tv-tuning-flash
  // CSS comment for why (reuses the "channel ready" noise texture as a
  // transition instead of a standing state).
  function showChannelTuningFlash() {
    var frame = els.videoBox.querySelector(".video-embed-frame");
    if (!frame) return;
    var flash = document.createElement("div");
    flash.className = "tv-tuning-flash";
    var canvas = document.createElement("canvas");
    canvas.className = "tv-static-noise";
    flash.appendChild(canvas);
    frame.appendChild(flash);
    var stop = startStaticNoise(canvas);
    setTimeout(function () { stop(); flash.remove(); }, 600);
  }

  // Loads `pos.item` (from computeChannelPosition() -- either a regular
  // queue entry or an active scheduledInsert) starting at `pos.offsetSec`
  // into the existing TV player shell, then chains to whatever's next on
  // natural end -- same provider-reuse logic as loadTVTrack, just with an
  // extra post-ready seek and a different "what happens next" hook.
  function loadChannelTrackAt(pos) {
    var item = pos.item;
    var ref = channelItemRef(item);
    if (!ref) {
      if (pos.kind === "queue") advanceChannelTrack();
      return;
    }
    var offsetSec = pos.offsetSec;
    // Deferred a tick -- this function may still rebuild
    // .video-embed-frame's innerHTML further down (provider switch/first
    // load), which would otherwise wipe out the flash the instant it's
    // appended since both happen in this same synchronous call.
    setTimeout(showChannelTuningFlash, 0);
    updateTVChannelTrackDetails(item);
    state.channel.currentTrackStartedAt = Date.now() - offsetSec * 1000;
    updateTVChannelComments(item, state.channel.currentTrackStartedAt);
    state.channel.currentKind = pos.kind;
    if (pos.kind === "queue") {
      state.channel.currentOrder = pos.order;
      state.channel.currentIndex = pos.index;
      state.channel.currentInsertVideoId = null;
      var nextItem = pos.order[(pos.index + 1) % pos.order.length];
      updateTVChannelStatus("🔴 You're tuned into the Channel" +
        (nextItem ? " — up next: " + channelItemTitle(nextItem) : ""));
    } else {
      state.channel.currentOrder = null;
      state.channel.currentIndex = -1;
      state.channel.currentInsertVideoId = item.videoId;
      updateTVChannelStatus("🔴 " + channelItemTitle(item) + " — back to the regular Channel after this");
    }

    function seekOnceReady(player, provider) {
      if (provider === "youtube") {
        try { if (offsetSec > 0.5) player.seekTo(offsetSec, true); } catch (e) {}
      } else if (provider === "vimeo" && player.setCurrentTime) {
        if (offsetSec > 0.5) player.setCurrentTime(offsetSec).catch(function () {});
      }
    }

    if (state.tv.player && state.tv.playerProvider === ref.provider && ref.provider === "youtube" && state.tv.player.loadVideoById) {
      state.tv.player.loadVideoById(ref.id, offsetSec);
      applyTVPlaybackState(state.tv.player, "youtube", true);
      return;
    }
    if (state.tv.player && state.tv.playerProvider === ref.provider && ref.provider === "vimeo" && state.tv.player.loadVideo) {
      state.tv.player.loadVideo(ref.id).then(function () {
        seekOnceReady(state.tv.player, "vimeo");
        applyTVPlaybackState(state.tv.player, "vimeo", true);
      }).catch(function () { if (state.tv.active) advanceChannelTrack(); });
      return;
    }

    if (state.tv.player && state.tv.player.destroy) {
      try { state.tv.player.destroy(); } catch (e) {}
    }
    state.tv.player = null;
    var frame = els.videoBox.querySelector(".video-embed-frame");
    if (frame) frame.innerHTML = TV_PLAYER_TARGET_INNER_HTML;
    createVideoPlayer("tvPlayerTarget", ref, {
      autoplay: true,
      controls: false,
      isStale: function () { return !state.tv.active || state.tvActiveTab !== "channel"; },
      onEnded: function () { if (state.tv.active && state.tvActiveTab === "channel") advanceChannelTrack(); },
      onError: function (code) {
        if (!state.tv.active || state.tvActiveTab !== "channel") return;
        if (code === YT_ERROR_NO_REFERRER) showTVPlaybackProblem(code, null);
        else advanceChannelTrack();
      },
      onReady: function (player) {
        state.tv.player = player;
        state.tv.playerProvider = ref.provider;
        seekOnceReady(player, ref.provider);
        applyTVPlaybackState(player, ref.provider, true);
      }
    });
  }

  // Natural end-of-track advance -- just steps to the next item in the same
  // (already-shuffled-if-applicable) order, no reshuffling on wrap. Keeping
  // the order fixed between admin-triggered reshuffles is what lets clients
  // that joined at different times stay on the same page, not just the same
  // video-within-a-loop.
  function advanceChannelTrack() {
    if (state.channel.currentKind === "insert") {
      // The interrupt just ended -- resync falls through to wherever the
      // regular queue's own clock says "now" is (see activeScheduledInsert).
      resyncChannelIfNeeded();
      return;
    }
    var order = state.channel.currentOrder || [];
    if (!order.length) return;
    var next = (state.channel.currentIndex + 1) % order.length;
    loadChannelTrackAt({ kind: "queue", order: order, index: next, item: order[next], offsetSec: 0 });
  }

  // Wall-clock safety net -- re-derives where the channel "should" be right
  // now and corrects if this client has drifted (a different video entirely,
  // or the same video but off by more than a few seconds). Also fires
  // whenever the Firestore doc itself changes, so an admin inserting/
  // removing/reordering while people are tuned in takes effect immediately
  // rather than only on their next natural track-end.
  function resyncChannelIfNeeded() {
    if (state.tvActiveTab !== "channel") return;
    if (!state.channel.doc) {
      updateTVChannelStatus("📺 Dead air — nothing queued on the Channel yet.");
      return;
    }
    var pos = computeChannelPosition(state.channel.doc);
    if (!pos) {
      updateTVChannelStatus("📺 Dead air — nothing queued on the Channel yet.");
      return;
    }
    var sameTrack = pos.kind === "insert"
      ? (state.channel.currentKind === "insert" && state.channel.currentInsertVideoId === pos.item.videoId)
      : (state.channel.currentKind === "queue" && state.channel.currentOrder && state.channel.currentOrder[state.channel.currentIndex] &&
          pos.order[pos.index] && state.channel.currentIndex === pos.index &&
          channelItemKey(state.channel.currentOrder[state.channel.currentIndex]) === channelItemKey(pos.order[pos.index]));
    if (!sameTrack) {
      loadChannelTrackAt(pos);
      return;
    }
    // Same track -- just check drift against actual playback position.
    // YouTube's getCurrentTime() is synchronous; Vimeo's returns a Promise.
    if (!state.tv.player || !state.tv.player.getCurrentTime) return;
    if (state.tv.playerProvider === "vimeo") {
      state.tv.player.getCurrentTime().then(function (current) {
        if (typeof current === "number" && Math.abs(current - pos.offsetSec) > CHANNEL_DRIFT_TOLERANCE_SEC && state.tv.player.setCurrentTime) {
          state.tv.player.setCurrentTime(pos.offsetSec).catch(function () {});
        }
      }).catch(function () {});
      return;
    }
    try {
      var current = state.tv.player.getCurrentTime();
      if (typeof current === "number" && Math.abs(current - pos.offsetSec) > CHANNEL_DRIFT_TOLERANCE_SEC) {
        state.tv.player.seekTo(pos.offsetSec, true);
      }
    } catch (e) {}
  }

  function subscribeChannelDoc() {
    if (state.channel.unsub) return;
    state.channel.unsub = db.collection("channel").doc("current").onSnapshot(function (doc) {
      state.channel.doc = doc.exists ? doc.data() : null;
      if (state.tvActiveTab === "channel") resyncChannelIfNeeded();
    }, function (err) {
      console.error("Channel doc listener failed:", err);
      updateTVChannelStatus("Couldn't load the Channel right now.");
    });
  }

  function teardownChannelMode() {
    clearChannelResyncTimer();
    stopTVChannelComments();
    stopLiveFavicon();
    if (state.channel.unsub) { state.channel.unsub(); state.channel.unsub = null; }
    state.channel.tuned = false;
    state.channel.currentKind = null;
    state.channel.currentOrder = null;
    state.channel.currentIndex = -1;
    state.channel.currentInsertVideoId = null;
    state.channel.currentTrackStartedAt = null;
  }

  // Custom playback controls -- YouTube/Vimeo's own native chrome is
  // deliberately turned off for TV Mode now (controls:false in every
  // createVideoPlayer() call in loadTVTrack()/loadChannelTrackAt()), in
  // keeping with the "curated channel, not on-demand seeking" feel --
  // these replace it with just what a real TV remote would have: play/
  // pause, next, mute, volume. No seek bar by design. Plain glyph icons
  // where the codebase already has precedent (▶ is used elsewhere, e.g.
  // tv-static-play-icon) or a plain filled SVG shape where it doesn't
  // (pause/speaker) -- Unicode media-control glyphs like ⏸/⏭/🔊 render as
  // full-color emoji on enough platforms to violate the no-emoji rule.
  var TV_ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.15em"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
  var TV_ICON_PLAY = "▶";
  var TV_ICON_SPEAKER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.15em"><path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M17 8a5 5 0 0 1 0 8"/><path d="M19.5 5.5a9 9 0 0 1 0 13"/></svg>';
  var TV_ICON_MUTED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.15em"><path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M17 9l5 6M22 9l-5 6"/></svg>';

  function updateTVPlayPauseUI() {
    els.tvPlayPauseBtn.innerHTML = state.tv.isPlaying ? TV_ICON_PAUSE : TV_ICON_PLAY;
    var label = state.tv.isPlaying ? "Pause" : "Play";
    els.tvPlayPauseBtn.title = label;
    els.tvPlayPauseBtn.setAttribute("aria-label", label);
    // Fullscreen HUD's twin button -- looked up fresh (this whole block
    // gets rebuilt on every provider switch, so a cached els reference
    // would go stale).
    var fsBtn = document.getElementById("tvFsPlayPauseBtn");
    if (fsBtn) {
      fsBtn.innerHTML = els.tvPlayPauseBtn.innerHTML;
      fsBtn.title = label;
      fsBtn.setAttribute("aria-label", label);
    }
  }

  function updateTVMuteUI() {
    els.tvMuteBtn.innerHTML = state.tv.isMuted ? TV_ICON_MUTED : TV_ICON_SPEAKER;
    var label = state.tv.isMuted ? "Unmute" : "Mute";
    els.tvMuteBtn.title = label;
    els.tvMuteBtn.setAttribute("aria-label", label);
    var fsBtn = document.getElementById("tvFsMuteBtn");
    if (fsBtn) {
      fsBtn.innerHTML = els.tvMuteBtn.innerHTML;
      fsBtn.title = label;
      fsBtn.setAttribute("aria-label", label);
    }
    var osd = document.getElementById("tvOsdMute");
    if (osd) osd.hidden = !state.tv.isMuted;
  }

  // Classic TV/DVD-remote on-screen volume indicator -- a green bar (fill
  // width = volume%) with a "VOLUME" label, shown on every change and
  // auto-hidden a beat after the last one (not tied to fullscreen -- the
  // main volume slider triggers it too). MUTE's own OSD (above) is
  // persistent instead of auto-hiding, since losing track of "am I still
  // muted" would be worse than a lingering label.
  var tvVolumeOsdHideTimer = null;
  var TV_VOLUME_OSD_HIDE_MS = 1500;
  function showTVVolumeOsd(vol) {
    var osd = document.getElementById("tvOsdVolume");
    var fill = document.getElementById("tvOsdVolumeFill");
    if (!osd || !fill) return;
    fill.style.width = Math.max(0, Math.min(100, vol)) + "%";
    osd.hidden = false;
    if (tvVolumeOsdHideTimer) clearTimeout(tvVolumeOsdHideTimer);
    tvVolumeOsdHideTimer = setTimeout(function () {
      tvVolumeOsdHideTimer = null;
      var el = document.getElementById("tvOsdVolume");
      if (el) el.hidden = true;
    }, TV_VOLUME_OSD_HIDE_MS);
  }

  function setTVPlaying(playing) {
    state.tv.isPlaying = playing;
    var p = state.tv.player;
    if (p) {
      if (state.tv.playerProvider === "youtube") {
        playing ? p.playVideo() : p.pauseVideo();
      } else if (p.play) {
        (playing ? p.play() : p.pause()).catch(function () {});
      }
    }
    updateTVPlayPauseUI();
  }

  function setTVMuted(muted) {
    state.tv.isMuted = muted;
    if (!muted) saveTVUnmutedPref(); // real click, see loadTVUnmutedPref()'s comment on state.tv above
    var p = state.tv.player;
    if (p) {
      if (state.tv.playerProvider === "youtube") {
        muted ? p.mute() : p.unMute();
      } else if (p.setMuted) {
        p.setMuted(muted).catch(function () {});
      }
    }
    updateTVMuteUI();
  }

  function setTVVolume(vol) {
    state.tv.volume = vol;
    var p = state.tv.player;
    if (p) {
      if (state.tv.playerProvider === "youtube") {
        p.setVolume(vol);
      } else if (p.setVolume) {
        p.setVolume(vol / 100).catch(function () {});
      }
    }
    if (vol > 0 && state.tv.isMuted) setTVMuted(false);
    els.tvVolumeSlider.value = vol;
    var fsSlider = document.getElementById("tvFsVolumeSlider");
    if (fsSlider) fsSlider.value = vol;
    showTVVolumeOsd(vol);
  }

  function updateTVCcUI() {
    els.tvCcBtn.classList.toggle("is-active", state.tv.ccEnabled);
  }

  // YouTube and Vimeo both require an explicit language on enable
  // ("en" -- not ideal for a non-English video, but there's no per-video
  // caption-language metadata in the catalog to do better, and both
  // SDKs fall back to whatever's actually available if "en" doesn't
  // exist rather than erroring). Neither SDK carries this choice across
  // a loadVideoById/loadVideo call, let alone a fresh player, so this is
  // re-applied on every track/provider change too -- see
  // applyTVPlaybackState().
  function setTVCaptions(enabled) {
    state.tv.ccEnabled = enabled;
    var p = state.tv.player;
    if (p) {
      if (state.tv.playerProvider === "youtube") {
        if (enabled) {
          if (p.loadModule) p.loadModule("captions");
          // {} here (instead of an explicit language, per the comment
          // above) doesn't reliably select a real track -- loadModule
          // fires and the button goes active, but no caption text
          // actually renders, so a session that toggled CC once already
          // and then judged "on" by whether text was showing could easily
          // read the states backwards.
          if (p.setOption) p.setOption("captions", "track", { languageCode: "en" });
        } else {
          // unloadModule() alone doesn't reliably stop captions that are
          // already showing -- a fresh player can start with YouTube's own
          // default caption state (independent of anything we've called),
          // and our very first setTVCaptions(false) on that track then had
          // no real track selection to unload in the first place. Clearing
          // the track explicitly is the actual "turn off" -- unloadModule
          // on top just tidies up the module itself.
          if (p.setOption) p.setOption("captions", "track", {});
          if (p.unloadModule) p.unloadModule("captions");
        }
      } else if (enabled) {
        if (p.enableTextTrack) p.enableTextTrack("en").catch(function () {});
      } else if (p.disableTextTrack) {
        p.disableTextTrack().catch(function () {});
      }
    }
    updateTVCcUI();
  }

  els.tvCcBtn.addEventListener("click", function () { setTVCaptions(!state.tv.ccEnabled); });

  els.tvShareBtn.addEventListener("click", function () { handleShareButtonClick(els.tvShareBtn); });

  // Doesn't preventDefault -- the link's own target="_blank" navigation
  // (opening the Google Form) proceeds exactly as before this was added.
  els.tvReportLink.addEventListener("click", function () {
    writeReportRecord(els.tvReportLink.getAttribute("data-rownum"));
  });

  // Carries the viewer's own volume/mute choice over to a (re)used or
  // freshly created player -- called from every branch of loadTVTrack()/
  // loadChannelTrackAt() so switching tracks doesn't silently reset the
  // volume they'd already set. `playing` is what THIS load wants
  // (autoplay vs. cued/startPaused, or always true for Channel Mode --
  // there's no per-viewer pause on a shared channel, same reasoning as
  // tvPowerSwitch staying hidden there).
  function applyTVPlaybackState(player, provider, playing) {
    if (provider === "youtube") {
      state.tv.isMuted ? player.mute() : player.unMute();
      player.setVolume(state.tv.volume);
    } else {
      player.setMuted(state.tv.isMuted).catch(function () {});
      player.setVolume(state.tv.volume / 100).catch(function () {});
    }
    setTVPlaying(playing);
    setTVCaptions(state.tv.ccEnabled); // re-applied per track/provider -- neither SDK carries a caption choice across a loadVideoById/loadVideo call, let alone a fresh player
    startTVSeekPoll();
  }

  els.tvPlayPauseBtn.addEventListener("click", function () { setTVPlaying(!state.tv.isPlaying); });
  els.tvMuteBtn.addEventListener("click", function () { setTVMuted(!state.tv.isMuted); });
  els.tvVolumeSlider.addEventListener("input", function () { setTVVolume(parseInt(els.tvVolumeSlider.value, 10)); });
  els.tvPrevBtn.addEventListener("click", previousTV);

  // ---- Custom seek bar --------------------------------------------------
  // Lives outside the player itself (native controls are off, see
  // .video-embed-frame iframe's pointer-events:none in styles.css --
  // that's also what this whole custom control set exists to replace).
  // Polled rather than event-driven since neither the YouTube nor Vimeo
  // SDK fires a "time updated" event -- both just expose a getter.
  function formatTVTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  var tvSeekPollTimer = null;
  var tvSeekDragging = false; // suppress poll updates while the viewer's own drag is in progress

  function updateTVSeekUI(cur, dur) {
    if (tvSeekDragging || !dur) return;
    els.tvSeekBar.max = Math.floor(dur);
    els.tvSeekBar.value = Math.floor(cur);
    els.tvSeekTime.textContent = formatTVTime(cur) + " / " + formatTVTime(dur);
  }

  function startTVSeekPoll() {
    stopTVSeekPoll();
    tvSeekPollTimer = setInterval(function () {
      var p = state.tv.player;
      if (!p) return;
      if (state.tv.playerProvider === "youtube") {
        if (p.getCurrentTime && p.getDuration) updateTVSeekUI(p.getCurrentTime(), p.getDuration());
      } else if (p.getCurrentTime && p.getDuration) {
        Promise.all([p.getCurrentTime(), p.getDuration()]).then(function (r) {
          updateTVSeekUI(r[0], r[1]);
        }).catch(function () {});
      }
    }, 500);
  }

  function stopTVSeekPoll() {
    if (tvSeekPollTimer) { clearInterval(tvSeekPollTimer); tvSeekPollTimer = null; }
  }

  els.tvSeekBar.addEventListener("input", function () {
    tvSeekDragging = true;
    els.tvSeekTime.textContent = formatTVTime(parseInt(els.tvSeekBar.value, 10)) + " / " + formatTVTime(parseInt(els.tvSeekBar.max, 10));
  });
  els.tvSeekBar.addEventListener("change", function () {
    var t = parseInt(els.tvSeekBar.value, 10);
    var p = state.tv.player;
    if (p) {
      if (state.tv.playerProvider === "youtube") {
        if (p.seekTo) p.seekTo(t, true);
      } else if (p.setCurrentTime) {
        p.setCurrentTime(t).catch(function () {});
      }
    }
    tvSeekDragging = false;
  });

  // Shared by every TV Mode entry point that actually starts playback
  // (tuneChannelMode/playArmedTV/startTVMode) -- the same controls
  // always appear together once something's playing; only the power
  // switch/skip button differ per entry point, so those stay separate.
  function showTVControls() {
    els.tvPlayPauseBtn.hidden = false;
    els.tvMuteBtn.hidden = false;
    els.tvVolumeSlider.hidden = false;
    els.tvReportLink.hidden = false;
    els.tvFavBtn.hidden = false;
    els.tvVoteBtn.hidden = false;
    els.tvPlaylistBtn.hidden = false;
    els.tvCropBtn.hidden = false;
    els.tvWidenBtn.hidden = false;
    els.tvFullscreenBtn.hidden = !document.fullscreenEnabled;
    els.tvCcBtn.hidden = false;
    els.tvShareBtn.hidden = false;
    // Channel Mode is the one TV state actually worth deep-linking to
    // precisely -- everyone who opens #tv-channel joins the same synced
    // stream. A filtered/random pool (#tv) just re-rolls per visitor, so
    // that's the fallback for every other tab.
    var tvShareIsChannel = state.tvActiveTab === "channel";
    els.tvShareBtn.setAttribute("data-sharehash", tvShareIsChannel ? "#tv-channel" : "#tv");
    els.tvShareBtn.setAttribute("data-sharetitle", tvShareIsChannel ? "MVG Library TV — Channel" : "MVG Library TV Mode");
    els.tvShareBtn.innerHTML = ICON_LINK;
    els.tvInfoBtn.hidden = false;
    updateTVPlayPauseUI();
    updateTVMuteUI();
    updateTVCcUI();
    els.tvVolumeSlider.value = state.tv.volume;
  }

  // Entry point for the Channel tab -- bypasses TV Mode's usual armed/
  // static "tap to play" screen entirely, since there's nothing to arm: you
  // tune in to whatever's already playing, like a real TV channel.
  function tuneChannelMode() {
    teardownTV();
    state.tv.active = true;
    state.tv.started = true;
    state.channel.tuned = true;
    ensureTVShell();
    updateTVChannelStatus("Tuning in…");
    showTVControls();
    history.replaceState(history.state, "", location.pathname + location.search + "#tv-channel");
    els.tvPowerSwitch.hidden = true; // no pause on a shared channel -- always on
    els.tvSkipBtn.hidden = true;     // skipping would only diverge this viewer from everyone else
    els.tvMagnetBtn.hidden = true;

    subscribeChannelDoc();
    if (state.channel.doc) resyncChannelIfNeeded();
    clearChannelResyncTimer();
    state.channel.resyncTimer = setInterval(resyncChannelIfNeeded, CHANNEL_RESYNC_INTERVAL_MS);
    startLiveFavicon();
  }

  // Keeps TV Mode "live" while it's open -- without this, changing a filter
  // only affected the pool a fresh Start TV Mode / Skip would draw from,
  // leaving whatever was already playing stuck until the viewer manually
  // closed and reopened the modal. Preserves play/pause state across the
  // swap (paused stays paused on the new pick, playing keeps playing) to
  // feel like actually changing the channel rather than restarting a video.
  // Before the viewer has pressed play there's no play/pause state to
  // preserve, so it just re-arms (re-rolls the hidden pick) instead.
  function refreshTVPoolIfActive() {
    if (els.tvModal.hidden) return;
    // A playlist-driven custom pool ignores Country/etc entirely (it's an
    // explicit, fixed list) -- once playing, there's nothing for a filter
    // change to do; while still armed, armTV() below already draws from it.
    if (state.tvCustomPool && state.tv.started) return;
    if (!state.tv.started) {
      armTV();
      return;
    }
    var pool = state.rows.filter(matchesFilters).filter(function (r) { return hasVideo(r); });
    if (!pool.length) {
      armTV(); // tears the player down and shows the no-matches message
      return;
    }
    var wasPaused = false;
    if (state.tv.player && state.tv.player.getPlayerState) {
      try { wasPaused = state.tv.player.getPlayerState() !== YT.PlayerState.PLAYING; } catch (e) {}
    }
    state.tv.queue = shuffle(pool);
    state.tv.index = 0;
    loadTVTrack(state.tv.queue[0], wasPaused);
  }

  // Reflects play/pause state on the ever-present power switch (replaces
  // the old "Exit" button -- see #tvPowerSwitch) rather than only showing a
  // control while actually playing.
  function updateTVPowerSwitch(isOn) {
    els.tvPowerSwitch.classList.toggle("is-on", isOn);
    els.tvPowerSwitch.setAttribute("aria-pressed", isOn ? "true" : "false");
  }

  // Picks a random track from the current filters and shows the static
  // "channel ready" screen instead of playing it immediately -- see
  // tvStaticMarkup(). Also used to re-roll while armed (filter changes) and
  // to return to the armed screen after exiting an actively playing track
  // (toggling the power switch off).
  function armTV() {
    teardownTV();
    var pool = state.tvCustomPool
      ? state.tvCustomPool.filter(function (r) { return hasVideo(r); })
      : state.rows.filter(matchesFilters).filter(function (r) { return hasVideo(r); });
    if (!pool.length) {
      els.videoBox.innerHTML = emptyTVMarkup();
      return;
    }
    state.tv.active = true;
    state.tv.queue = shuffle(pool);
    state.tv.index = 0;
    els.videoBox.innerHTML = tvStaticMarkup();
    stopArmedStaticNoise = startStaticNoise(els.videoBox.querySelector(".tv-static-noise"));
    els.tvPowerSwitch.hidden = false;
    updateTVPowerSwitch(false);
    els.tvMagnetBtn.hidden = false; // only meaningful over the static screen -- gone once something's actually playing
  }

  function playArmedTV() {
    if (!state.tv.active || !state.tv.queue.length) return;
    state.tv.started = true;
    ensureTVShell();
    loadTVTrack(state.tv.queue[state.tv.index]);
    els.tvSkipBtn.hidden = false;
    els.tvPrevBtn.hidden = false;
    els.tvSeekRow.hidden = false;
    showTVControls();
    els.tvPowerSwitch.hidden = false;
    updateTVPowerSwitch(true);
    els.tvMagnetBtn.hidden = true;
  }

  // Used by "Play All" (Featured/Latest/Recently Viewed/Favorites), which
  // already has a specific curated list in mind -- so it skips the armed/
  // hidden-identity screen and just plays index 0 immediately, unlike the
  // plain TV Mode entry points (see openTVModalFresh/armTV).
  function startTVMode(customPool) {
    openTVModal();
    var pool = customPool || state.rows.filter(matchesFilters).filter(function (r) { return hasVideo(r); });
    if (!pool.length) {
      els.videoBox.innerHTML = emptyTVMarkup();
      return;
    }
    state.tv.active = true;
    state.tv.started = true;
    state.tv.queue = shuffle(pool);
    state.tv.index = 0;
    ensureTVShell();
    loadTVTrack(state.tv.queue[0]);
    els.tvSkipBtn.hidden = false;
    els.tvPrevBtn.hidden = false;
    els.tvSeekRow.hidden = false;
    showTVControls();
    els.tvPowerSwitch.hidden = false;
    updateTVPowerSwitch(true);
    els.tvMagnetBtn.hidden = true;
  }

  // Every strip's title does the same thing as its own Play All -- see
  // the *TitleBtn bindings above and the HTML comment near
  // openMyQueuePlayer()/els.myQueueTitleBtn.
  function playAllFeatured() { startTVMode(featuredPool.filter(function (r) { return hasVideo(r); })); }
  els.featuredPlayAll.addEventListener("click", playAllFeatured);
  els.featuredTitleBtn.addEventListener("click", playAllFeatured);

  function playAllLatest() { startTVMode(latestPool.filter(function (r) { return hasVideo(r); })); }
  els.latestPlayAll.addEventListener("click", playAllLatest);
  els.latestTitleBtn.addEventListener("click", playAllLatest);

  function playAllRecent() { startTVMode(recentPool.filter(function (r) { return hasVideo(r); })); }
  els.recentPlayAll.addEventListener("click", playAllRecent);
  els.recentTitleBtn.addEventListener("click", playAllRecent);

  function playAllFavorites() { startTVMode(favoritesPool.filter(function (r) { return hasVideo(r); })); }
  els.favoritesPlayAll.addEventListener("click", playAllFavorites);
  els.favoritesTitle.addEventListener("click", playAllFavorites);

  els.myQueuePlayAll.addEventListener("click", openMyQueuePlayer);

  // Skip/Report issue/Exit live beside Clear filters (in
  // .filters-toggle-row) rather than in a player overlay bar -- easier to
  // reach on mobile without a thumb covering the video, and there's no bar
  // left to put them in now that the redundant title is gone. Skip only
  // matters once actually playing (see playArmedTV()/startTVMode() for the
  // show, teardownTV() for the hide).
  els.tvSkipBtn.addEventListener("click", function () {
    advanceTV();
  });

  // Ever-present power switch (replaces the old "Exit" button) -- visible
  // the whole time TV Mode is open, armed or playing, not just while
  // playing. Off -> on presses play on whatever's armed; on -> off goes
  // back to the armed/static screen (same as the old Exit).
  els.tvPowerSwitch.addEventListener("click", function () {
    if (state.tv.started) {
      armTV();
    } else {
      playArmedTV();
    }
  });

  els.tvFavBtn.addEventListener("click", function () {
    var row = state.tv.queue[state.tv.index];
    if (!row) return;
    var nowFavorite = toggleFavorite(row.rowNum);
    els.tvFavBtn.classList.toggle("is-active", nowFavorite);
    els.tvFavBtn.textContent = nowFavorite ? "♥" : "♡";
    renderFavoritesStrip(state.rows);
  });

  els.tvCropBtn.addEventListener("click", function () {
    state.tv.crop = !state.tv.crop;
    saveTVCropPref(state.tv.crop);
    applyTVCrop();
  });

  els.tvWidenBtn.addEventListener("click", function () {
    state.tv.size = state.tv.size === "large" ? "small" : "large";
    saveTVSizePref(state.tv.size);
    applyTVSize();
  });

  els.tvVoteBtn.addEventListener("click", function () {
    var row = state.tv.queue[state.tv.index];
    if (!row) return;
    voteForRowNum(row.rowNum, els.tvVoteBtn);
  });

  // Toggles a lightweight info panel in place (title/tags/credits/
  // description, reusing the lightbox's own markup -- see tvInfoMarkup())
  // rather than opening the real entry lightbox, which would tear down TV
  // playback (see openLightbox()).
  els.tvInfoBtn.addEventListener("click", function () {
    els.tvInfoPanel.hidden = !els.tvInfoPanel.hidden;
  });

  els.tvAdminEditBtn.addEventListener("click", function () {
    var row = state.tv.queue[state.tv.index];
    if (!row) return;
    closeTVModal();
    openAdminEditForRow(row.rowNum);
  });

  els.tvAdminDeleteBtn.addEventListener("click", function () {
    var row = state.tv.queue[state.tv.index];
    if (!row) return;
    var label = (row.artist ? row.artist + " — " : "") + (row.song || "(untitled)");
    deleteRowByAdmin(row.rowNum, label, closeTVModal);
  });

  els.tvAdminCoverBtn.addEventListener("click", function () {
    var row = state.tv.queue[state.tv.index];
    if (!row) return;
    downloadCoverArt(row, els.tvAdminCoverBtn);
  });

  els.tvModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  // ---- Lightbox ----

  // Same director scores highest (an explicit creative-credit match), same
  // artist next, then one point per overlapping genre -- ranked rather than
  // filtered-and-truncated so a video with several weak genre overlaps
  // doesn't crowd out a single strong director/artist match.
  function relatedEntries(row) {
    var genres = row.genres || [];
    var scored = [];
    state.rows.forEach(function (r) {
      if (r.rowNum === row.rowNum || !hasVideo(r)) return;
      var score = 0;
      if (row.director && r.director === row.director) score += 3;
      if (row.artist && r.artist === row.artist) score += 2;
      if (genres.length && r.genres) {
        score += r.genres.filter(function (g) { return genres.indexOf(g) !== -1; }).length;
      }
      if (score > 0) scored.push({ row: r, score: score });
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.slice(0, 6).map(function (x) { return x.row; });
  }

  function lightboxRelatedHtml(row) {
    var related = relatedEntries(row);
    if (!related.length) return "";
    var items = related.map(function (r) {
      var thumbAlt = escapeHtml((r.song || "Untitled") + (r.artist ? " — " + r.artist : ""));
      var label = escapeHtml(r.song || "(untitled)") + (r.artist ? " — " + escapeHtml(r.artist) : "");
      return '<button type="button" class="related-btn" data-row="' + escapeHtml(r.rowNum) + '">' +
        '<span class="related-btn-thumb">' + videoThumbImgHtml(r, thumbAlt) + "</span>" +
        '<span class="related-btn-label">' + label + "</span>" +
      "</button>";
    }).join("");
    return '<div class="lightbox-related"><span class="lightbox-related-label">Related:</span><div class="related-btn-row">' + items + "</div></div>";
  }

  // ---- Per-video comments -----------------------------------------------
  // Flat `comments` collection (not a subcollection) filtered by rowNum,
  // same shape/convention as the message board's `messages` collection --
  // public read, signed-in + not-banned create, admin-only delete. See
  // firestore.rules and the composite (rowNum, createdAt) index it needs.
  var commentsUnsub = null;

  function lightboxCommentsHtml(row) {
    var composer = currentUser
      ? '<form class="comment-form" id="commentForm" data-rownum="' + escapeHtml(row.rowNum) + '">' +
          '<textarea id="commentInput" rows="2" maxlength="1000" placeholder="Add a comment…" required></textarea>' +
          '<button type="submit" class="submit-form-btn">Post</button>' +
        "</form>"
      : '<p class="comment-signin-note"><button type="button" class="submit-form-btn" id="commentSignInBtn">Sign in with Google</button> to leave a comment.</p>';
    return '<div class="lightbox-comments">' +
      '<h3 class="lightbox-comments-title">Comments</h3>' +
      composer +
      '<div class="comment-list" id="commentList"><p class="comment-empty">Loading comments…</p></div>' +
    "</div>";
  }

  function renderCommentList(docs) {
    var listEl = document.getElementById("commentList");
    if (!listEl) return; // lightbox closed or switched to another row while this snapshot was in flight
    if (!docs.length) {
      listEl.innerHTML = '<p class="comment-empty">No comments yet — be the first.</p>';
      return;
    }
    listEl.innerHTML = docs.map(function (doc) {
      var d = doc.data();
      var when = d.createdAt && d.createdAt.toDate ? formatMsgBoardTime(d.createdAt.toDate()) : "";
      var deleteBtn = adminUiActive()
        ? '<button type="button" class="comment-delete-btn" data-commentid="' + doc.id + '" aria-label="Delete comment" title="Delete comment">' + ICON_TRASH + "</button>"
        : "";
      return '<div class="comment-item">' +
        '<div class="comment-item-meta">' +
          '<span class="comment-item-author">' + escapeHtml(d.authorName || "Anonymous") + "</span>" +
          '<span class="comment-item-time">' + escapeHtml(when) + "</span>" +
          '<span class="comment-item-actions">' + commentModButtonsHtml(d) + deleteBtn + "</span>" +
        "</div>" +
        '<div class="comment-item-text">' + escapeHtml(d.text || "") + "</div>" +
      "</div>";
    }).join("");
  }

  function startCommentsListener(rowNum) {
    if (commentsUnsub) { commentsUnsub(); commentsUnsub = null; }
    commentsUnsub = db.collection("comments").where("rowNum", "==", rowNum).orderBy("createdAt", "asc").limit(200)
      .onSnapshot(function (snap) {
        renderCommentList(snap.docs);
      }, function (err) {
        console.error("Comments listener failed:", err);
        var listEl = document.getElementById("commentList");
        if (listEl) listEl.innerHTML = '<p class="comment-empty">Couldn\'t load comments.</p>';
      });
  }

  // ---- Suggest an edit ---------------------------------------------------
  // Lightweight crowdsourced data-quality flow: any signed-in visitor can
  // propose a single-field correction from the video lightbox. Nothing
  // applies automatically -- it lands in editSuggestions as "pending" for
  // an admin to Accept (writes the value straight to the video doc and
  // republishes, see goAdminSuggestions() below) or Decline.
  var EDIT_SUGGESTION_FIELDS = [
    { key: "artist", label: "Artist" },
    { key: "song", label: "Song Title" },
    { key: "director", label: "Director" },
    { key: "category", label: "Category" },
    { key: "year", label: "Year" },
    { key: "releaseDate", label: "Release date" },
    { key: "studio", label: "Studio" },
    { key: "producer", label: "Producer" },
    { key: "dp", label: "Director of Photography" },
    { key: "editor", label: "Editor" },
    { key: "choreographer", label: "Choreographer" },
    { key: "country", label: "Country" },
    { key: "genres", label: "Genres (comma-separated)" },
    { key: "description", label: "Description" },
    { key: "flavorTextOverride", label: "Card Text Override" },
    { key: "youtube", label: "YouTube Link" },
    { key: "vimeo", label: "Vimeo Link" },
    { key: "mvg", label: "MVG Link (Instagram Reel)" }
  ];
  var suggestEditRowNum = null;

  function suggestEditCurrentValue(row, field) {
    if (field === "genres") return (row.genres || []).join(", ");
    return row[field] || "";
  }

  function openSuggestEditModal(rowNum) {
    var row = findRowByNum(rowNum);
    if (!row) return;
    suggestEditRowNum = rowNum;
    els.suggestEditIntro.textContent = 'For "' + (row.song || "this entry") + '"' + (row.artist ? " by " + row.artist : "") + " -- an admin reviews every suggestion before it's applied.";
    els.suggestEditField.innerHTML = EDIT_SUGGESTION_FIELDS.map(function (f) {
      return '<option value="' + f.key + '">' + escapeHtml(f.label) + "</option>";
    }).join("");
    els.suggestEditField.value = EDIT_SUGGESTION_FIELDS[0].key;
    els.suggestEditCurrent.value = suggestEditCurrentValue(row, els.suggestEditField.value);
    els.suggestEditValue.value = "";
    els.suggestEditNote.value = "";
    els.suggestEditStatus.hidden = true;
    els.suggestEditSubmitBtn.disabled = false;
    els.suggestEditModal.hidden = false;
    els.suggestEditModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeSuggestEditModal() {
    if (els.suggestEditModal.hidden) return;
    els.suggestEditModal.hidden = true;
    unlockBodyScroll();
  }

  els.suggestEditClose.addEventListener("click", dismissTopModal);
  els.suggestEditModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  els.suggestEditField.addEventListener("change", function () {
    var row = findRowByNum(suggestEditRowNum);
    if (row) els.suggestEditCurrent.value = suggestEditCurrentValue(row, els.suggestEditField.value);
  });

  els.suggestEditForm.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!currentUser) {
      auth.signInWithPopup(googleProvider).catch(function (err) { console.error("Sign-in failed:", err); });
      return;
    }
    var row = findRowByNum(suggestEditRowNum);
    if (!row) return;
    var field = els.suggestEditField.value;
    var fieldMeta = EDIT_SUGGESTION_FIELDS.filter(function (f) { return f.key === field; })[0];
    var suggestedValue = els.suggestEditValue.value.trim();
    if (!suggestedValue) return;
    els.suggestEditSubmitBtn.disabled = true;
    db.collection("editSuggestions").add({
      rowNum: row.rowNum,
      field: field,
      fieldLabel: fieldMeta ? fieldMeta.label : field,
      currentValue: suggestEditCurrentValue(row, field),
      suggestedValue: suggestedValue,
      note: els.suggestEditNote.value.trim(),
      entryLabel: (row.artist ? row.artist + " — " : "") + (row.song || "(untitled)"),
      submittedByUid: currentUser.uid,
      submittedByName: currentUser.displayName || currentUser.email || "Anonymous",
      status: "pending",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      els.suggestEditStatus.textContent = "Thanks! An admin will review this suggestion.";
      els.suggestEditStatus.className = "submit-form-status";
      els.suggestEditStatus.hidden = false;
      els.suggestEditValue.value = "";
      els.suggestEditNote.value = "";
    }).catch(function (err) {
      console.error("Submitting edit suggestion failed:", err);
      els.suggestEditStatus.textContent = "Couldn't submit that -- please try again.";
      els.suggestEditStatus.className = "submit-form-status is-error";
      els.suggestEditStatus.hidden = false;
    }).finally(function () {
      els.suggestEditSubmitBtn.disabled = false;
    });
  });

  function creditsHtml(row) {
    var pairs = [];
    if (row.director) pairs.push(["Director", row.director]);
    if (row.releaseDate) pairs.push(["Release date", row.releaseDate]);
    else if (row.year) pairs.push(["Year", row.year]);
    if (row.studio) pairs.push(["Studio", row.studio]);
    if (row.country) pairs.push(["Country", normalizeCountry(row.country)]);
    if (row.producer) pairs.push(["Producer", row.producer]);
    if (row.dp) pairs.push(["DP", row.dp]);
    if (row.editor) pairs.push(["Editor", row.editor]);
    if (row.choreographer) pairs.push(["Choreographer", row.choreographer]);
    if (!pairs.length) return "";
    var rowsHtml = pairs.map(function (p) {
      return "<dt>" + escapeHtml(p[0]) + "</dt><dd>" + escapeHtml(p[1]) + "</dd>";
    }).join("");
    return '<dl class="lightbox-credits">' + rowsHtml + "</dl>";
  }

  // ---- Profile <-> catalog credit matching ----------------------------

  // Cross-references a Profile's display name against the catalog's own
  // free-text credit fields, so a profile can surface "videos in the
  // library credited to you" without a separate manual linking step.
  // Exact match only (after normalization) -- deliberately no partial/
  // fuzzy matching. A real credit that just doesn't match exactly
  // (spelling/formatting differences) is a false negative, which is the
  // safer failure mode here vs. a false positive linking someone to a
  // video that isn't actually theirs.
  var PROFILE_CREDIT_FIELDS = [
    ["artist", "Artist"],
    ["director", "Director"],
    ["producer", "Producer"],
    ["dp", "DP"],
    ["editor", "Editor"],
    ["choreographer", "Choreographer"],
    ["studio", "Studio"]
  ];
  var PROFILE_CREDITS_MAX = 12;

  // Director is entered "Last name, first name" (see the add/edit form
  // placeholder) -- reversed to natural order before comparing against a
  // profile's displayName. producer/dp/editor/choreographer can list
  // multiple people in one field (formatting varies -- commas, "&", "and")
  // which isn't split apart here, so a multi-name field just won't match
  // any single person exactly; same safer-false-negative tradeoff as above.
  function normalizeCreditName(name, isDirector) {
    var s = String(name || "").trim();
    if (!s) return "";
    if (isDirector) {
      var parts = s.split(",");
      if (parts.length === 2) s = parts[1].trim() + " " + parts[0].trim();
    }
    return s.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
  }

  function findCatalogCreditsForProfile(profile) {
    var target = normalizeCreditName(profile.displayName, false);
    if (!target) return [];
    var matches = [];
    state.rows.forEach(function (row) {
      if (!hasVideo(row)) return;
      for (var i = 0; i < PROFILE_CREDIT_FIELDS.length; i++) {
        var field = PROFILE_CREDIT_FIELDS[i][0];
        var val = normalizeCreditName(row[field], field === "director");
        if (val && val === target) {
          matches.push({ row: row, roleLabel: PROFILE_CREDIT_FIELDS[i][1] });
          break; // one credit tag per video is enough, even if it matches more than one field
        }
      }
    });
    matches.sort(function (a, b) { return parseInt(b.row.rowNum, 10) - parseInt(a.row.rowNum, 10); });
    return matches;
  }

  function profileCreditsHtml(profile) {
    var matches = findCatalogCreditsForProfile(profile);
    if (!matches.length) return "";
    var items = matches.slice(0, PROFILE_CREDITS_MAX).map(function (m) {
      var label = escapeHtml(m.row.song || "(untitled)") + (m.row.artist ? " — " + escapeHtml(m.row.artist) : "");
      return '<button type="button" class="related-btn" data-row="' + escapeHtml(m.row.rowNum) + '" title="' + escapeHtml(m.roleLabel) + ' credit">' + label + "</button>";
    }).join("");
    return '<div class="lightbox-related"><span class="lightbox-related-label">Credits in the library (name match):</span>' + items + "</div>";
  }

  // ---- Profile verification ----------------------------------------------
  // Turns the passive credit-matching above into an active trust signal: a
  // profile owner with at least one matched catalog credit can request a
  // verified badge, an admin reviews the match and approves/declines (see
  // the admin panel's Verification Requests view). Status is a separate
  // request/review doc (verificationRequests, owner+admin read only); the
  // public-facing "is this uid verified" flag lives in its own
  // world-readable verifiedProfiles/{uid} existence-check collection (see
  // loadVerifiedProfiles() above) so approving one never needs write access
  // to someone else's profiles/{uid} doc.
  function profileVerifyAreaHtml(profile) {
    if (profile.uid !== currentUser.uid) return "";
    if (verifiedProfileUids[profile.uid]) return "";
    if (!findCatalogCreditsForProfile(profile).length) return "";
    return '<div class="profile-verify-area" id="profileVerifyArea"><button type="button" class="profile-request-btn" disabled>Checking…</button></div>';
  }

  function renderProfileVerifyArea(pending) {
    var area = document.getElementById("profileVerifyArea");
    if (!area) return; // lightbox moved on already
    area.innerHTML = pending
      ? '<button type="button" class="profile-request-btn" disabled>Verification request pending review</button>'
      : '<button type="button" class="profile-request-btn" id="profileVerifyBtn">Get verified</button>';
  }

  function checkVerificationStatus(uid) {
    return db.collection("verificationRequests").where("profileUid", "==", uid).where("status", "==", "pending").limit(1).get()
      .then(function (snap) { return !snap.empty; })
      .catch(function (err) {
        console.error("Checking verification status failed:", err);
        return false;
      });
  }

  function sendVerificationRequest(profile) {
    var matches = findCatalogCreditsForProfile(profile);
    var area = document.getElementById("profileVerifyArea");
    if (area) area.innerHTML = '<button type="button" class="profile-request-btn" disabled>Sending…</button>';
    db.collection("verificationRequests").add({
      profileUid: profile.uid,
      profileName: profile.displayName || "",
      matchedRowNums: matches.slice(0, 12).map(function (m) { return m.row.rowNum; }),
      status: "pending",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      renderProfileVerifyArea(true);
    }).catch(function (err) {
      console.error("Sending verification request failed:", err);
      if (area) area.innerHTML = '<button type="button" class="profile-request-btn" id="profileVerifyBtn">Get verified</button>';
      alert("Couldn't send that -- please try again.");
    });
  }

  var ICON_INSTAGRAM = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.2c3.2 0 3.6 0 4.9.07 1.3.06 2.2.27 2.9.56.8.3 1.4.7 2 1.4.6.6 1 1.2 1.4 2 .3.7.5 1.6.6 2.9.06 1.3.07 1.7.07 4.9s0 3.6-.07 4.9c-.06 1.3-.27 2.2-.56 2.9a5.8 5.8 0 0 1-1.4 2 5.8 5.8 0 0 1-2 1.4c-.7.3-1.6.5-2.9.56-1.3.06-1.7.07-4.9.07s-3.6 0-4.9-.07c-1.3-.06-2.2-.27-2.9-.56a5.8 5.8 0 0 1-2-1.4 5.8 5.8 0 0 1-1.4-2c-.3-.7-.5-1.6-.56-2.9C2.2 15.6 2.2 15.2 2.2 12s0-3.6.07-4.9c.06-1.3.27-2.2.56-2.9.3-.8.7-1.4 1.4-2 .6-.6 1.2-1 2-1.4.7-.3 1.6-.5 2.9-.56C8.4 2.2 8.8 2.2 12 2.2Zm0 1.8c-3.15 0-3.52 0-4.76.07-1.03.05-1.6.22-1.97.36-.5.2-.85.42-1.22.79-.37.37-.6.72-.79 1.22-.14.37-.3.94-.36 1.97C2.8 8.48 2.8 8.85 2.8 12s0 3.52.1 4.76c.06 1.03.22 1.6.36 1.97.2.5.42.85.79 1.22.37.37.72.6 1.22.79.37.14.94.3 1.97.36 1.24.06 1.6.07 4.76.07s3.52 0 4.76-.07c1.03-.06 1.6-.22 1.97-.36.5-.2.85-.42 1.22-.79.37-.37.6-.72.79-1.22.14-.37.3-.94.36-1.97.06-1.24.07-1.6.07-4.76s0-3.52-.07-4.76c-.06-1.03-.22-1.6-.36-1.97a3.3 3.3 0 0 0-.79-1.22 3.3 3.3 0 0 0-1.22-.79c-.37-.14-.94-.3-1.97-.36C15.52 4 15.15 4 12 4Zm0 3.4a4.6 4.6 0 1 1 0 9.2 4.6 4.6 0 0 1 0-9.2Zm0 1.8a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Zm5.86-2a1.08 1.08 0 1 1-2.16 0 1.08 1.08 0 0 1 2.16 0Z"/></svg>';

  // Outline icons (Feather/Tabler-style stroke path, matching the top-bar
  // search/settings/admin/sign-in icons) -- per house policy, real emoji
  // (colorful pictographs) never go back in; when a UI element genuinely
  // needs an icon, it's one of these instead. Plain monochrome text
  // symbols already in use elsewhere (▾ ▴ ▶ ✓ ♥ ♡ ✎) are NOT emoji and
  // are explicitly out of scope for this -- don't "fix" those too.
  var ICON_TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.15em"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';
  var ICON_PIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:0.9em;height:0.9em;vertical-align:-0.1em"><path d="M12 22s7-7.58 7-12a7 7 0 1 0-14 0c0 4.42 7 12 7 12Z"/><circle cx="12" cy="10" r="2.5"/></svg>';
  var ICON_LINK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.15em"><path d="M15 7h3a5 5 0 0 1 0 10h-3"/><path d="M9 17H6a5 5 0 0 1 0-10h3"/><line x1="8" y1="12" x2="16" y2="12"/></svg>';

  function destroyLightboxPlayer() {
    if (state.lightboxPlayer && state.lightboxPlayer.destroy) {
      try { state.lightboxPlayer.destroy(); } catch (e) {}
    }
    state.lightboxPlayer = null;
  }

  function showLightboxVideoFallback(youtubeUrl) {
    destroyLightboxVideoFrame();
    var slot = document.getElementById("lightboxVideoSlot");
    if (!slot) return;
    // Replaces the placeholder slot (not the video frame -- that's now a
    // separate, already-destroyed document.body-level element) since the
    // fallback message is a normal in-flow block, not absolutely positioned
    // the way the real player is.
    var replacement = document.createElement("div");
    replacement.className = "lightbox-video-empty";
    replacement.innerHTML = "This video can't be played here.<br>" +
      '<a class="lightbox-fallback-link" href="' + escapeHtml(youtubeUrl) + '" target="_blank" rel="noopener noreferrer">▶ Watch on YouTube</a>';
    slot.replaceWith(replacement);
  }

  function openLightbox(row) {
    if (state.tv.active) { teardownTV(); els.videoBox.innerHTML = ""; moveVideoPairHome(); }
    closePlaylistPlayer(); // same orphaned-player bug class as closeLightbox() missing this used to cause -- see its own PIP fix earlier this session

    // Reusing the still-live frame/player (rather than destroying and
    // recreating it) is what makes clicking a detached mini player reopen
    // the full lightbox without restarting playback -- only possible when
    // it's the SAME row's video currently floating.
    var reuseFrame = lightboxPipDetached && lightboxVideoFrameRowNum === row.rowNum;
    // A DIFFERENT video is floating -- only one should ever play at once.
    // Autoplay on: the new one is about to start immediately, so stop the
    // old one right away. Autoplay off: leave it playing until the new one
    // actually does (deferred via onPlay further down).
    var deferOldPip = false;
    if (reuseFrame) {
      teardownLightboxDockSync();
    } else if (lightboxPipDetached && lightboxVideoFrameRowNum && lightboxVideoFrameRowNum !== row.rowNum) {
      if (loadAutoplayPref()) {
        destroyLightboxVideoFrame();
      } else {
        discardOldLightboxPip(); // in case an earlier deferred switch never got to finish
        lightboxOldPipFrameEl = lightboxVideoFrameEl;
        lightboxOldPipPlayer = state.lightboxPlayer;
        lightboxVideoFrameEl = null;
        lightboxVideoFrameRowNum = null;
        lightboxPipMode = "docked";
        lightboxPipDetached = false;
        state.lightboxPlayer = null;
        deferOldPip = true;
      }
    } else {
      destroyLightboxVideoFrame();
    }
    // A profile's credits list (profileCreditsHtml()) can link straight
    // into a video from inside a profile lightbox -- clean up its Leaflet
    // map instance first, since it'd otherwise be left referencing a DOM
    // node this overwrites. No-op if no map is open.
    destroyProfileLightboxMap();
    els.spotlightSidebar.classList.add("is-hidden-for-lightbox");
    state.lightboxRowNum = row.rowNum;
    state.lightboxProfileUid = null;
    document.title = (row.song || "Untitled") + (row.artist ? " — " + row.artist : "") + " | MVG Library";
    pushRecentlyViewed(row.rowNum);
    renderRecentList(state.rows);

    var videoRef = getRowVideoRef(row);
    var id = videoRef ? videoRef.id : null;
    var videoHtml = videoRef
      ? '<div class="lightbox-video-slot" id="lightboxVideoSlot"></div>'
      : '<div class="lightbox-video-empty">No video available for this entry.</div>';

    var sub = [];
    if (row.artist) sub.push(escapeHtml(row.artist));

    var tagHtml = row.category ? '<span class="tag ' + categoryTagClass(row.category) + '">' + escapeHtml(row.category) + "</span>" : "";
    var genreTags = (row.genres || []).map(function (g) {
      return '<span class="tag tag-default">' + escapeHtml(g) + "</span>";
    }).join("");

    var descHtml = row.description
      ? '<p class="lightbox-desc">' + escapeHtml(row.description) + "</p>"
      : '<p class="lightbox-desc placeholder">No writeup yet.</p>';

    var links = "";
    if (row.mvg) {
      links += '<a class="icon-btn" href="' + escapeHtml(row.mvg) + '" target="_blank" rel="noopener noreferrer" title="View on Instagram" aria-label="View on Instagram">' + ICON_INSTAGRAM + "</a>";
    }

    if (lightboxAdController) { lightboxAdController.stop(); lightboxAdController = null; }

    var adminEditBtn = adminUiActive()
      ? '<button type="button" class="lightbox-admin-edit-btn" data-rownum="' + escapeHtml(row.rowNum) + '" title="Edit entry (admin)" aria-label="Edit entry">✎ Edit</button>'
      : "";
    var adminDeleteBtn = adminUiActive()
      ? '<button type="button" class="lightbox-admin-delete-btn" data-rownum="' + escapeHtml(row.rowNum) + '" data-label="' + escapeHtml((row.artist ? row.artist + " — " : "") + (row.song || "(untitled)")) + '" title="Delete entry (admin)" aria-label="Delete entry">' + ICON_TRASH + ' Delete</button>'
      : "";
    var adminCoverBtn = adminUiActive()
      ? '<button type="button" class="lightbox-admin-cover-btn" data-rownum="' + escapeHtml(row.rowNum) + '" title="Download cover art (admin)" aria-label="Download cover art">⬇ Cover art</button>'
      : "";

    els.lightboxContent.innerHTML =
      '<div class="ad-placeholder" id="lightboxAdPlaceholder" hidden></div>' +
      videoHtml +
      '<div class="lightbox-body">' +
      '<div class="lightbox-title-row">' +
      '<h2 class="lightbox-title">' + escapeHtml(row.song || "(untitled)") + "</h2>" +
      '<div class="lightbox-title-actions">' +
      adminEditBtn +
      adminDeleteBtn +
      adminCoverBtn +
      '<button type="button" class="lightbox-playlist-btn" data-rownum="' + escapeHtml(row.rowNum) + '" title="Add to playlist" aria-label="Add to playlist">+</button>' +
      lightboxVoteBtnHtml(row) +
      '<button type="button" class="lightbox-fav-btn' + (isFavorite(row.rowNum) ? " is-active" : "") + '" data-rownum="' + escapeHtml(row.rowNum) + '" title="Favorite" aria-label="Toggle favorite">' + (isFavorite(row.rowNum) ? "♥" : "♡") + "</button>" +
      shareButtonHtml(lightboxHash(row), (row.song || "Untitled") + (row.artist ? " — " + row.artist : "")) +
      '<button type="button" class="lightbox-widen-btn" title="Widen player" aria-label="Toggle player size">⤢</button>' +
      '<button type="button" class="lightbox-report-menu-btn" data-rownum="' + escapeHtml(row.rowNum) + '" data-report-url="' + escapeHtml(reportFormUrl(row)) + '" aria-haspopup="true" aria-expanded="false">Report an issue</button>' +
      "</div>" +
      "</div>" +
      (sub.length ? '<p class="lightbox-subtitle">' + sub.join(" · ") + "</p>" : "") +
      '<div class="lightbox-tag-row">' + tagHtml + genreTags + "</div>" +
      creditsHtml(row) +
      descHtml +
      '<a class="lightbox-card-link" href="#" data-rownum="' + escapeHtml(row.rowNum) + '">Download trading card</a>' +
      (links ? '<div class="lightbox-links">' + links + "</div>" : "") +
      lightboxRelatedHtml(row) +
      lightboxCommentsHtml(row) +
      "</div>";

    els.lightbox.hidden = false;
    els.lightboxPanel.scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
    // Reflects the open video in the address bar so it's a real, shareable
    // link -- replaceState (not push) so this only ever rewrites whatever
    // entry pushModalHistory() just made current, never adds its own
    // history entry. Back/closing still lands on the pre-modal URL
    // underneath, hash and all, exactly as before this was added.
    history.replaceState(history.state, "", location.pathname + location.search + lightboxHash(row));
    applyLightboxSize();
    startCommentsListener(row.rowNum);

    var lightboxAdEl = document.getElementById("lightboxAdPlaceholder");
    if (lightboxAdEl) {
      var adRowNumAtOpen = row.rowNum;
      onTopAdsReady(function (ads) {
        // bail if the lightbox was closed or switched to another entry
        // while waiting for the ad data to arrive -- checked after
        // els.lightbox.hidden is set above so this also works correctly
        // when the callback fires synchronously (cache already warm)
        if (els.lightbox.hidden || state.lightboxRowNum !== adRowNumAtOpen) return;
        lightboxAdController = renderAdSlideshowInto(lightboxAdEl, ads, TOP_AD_DEFAULT_SECONDS);
        // The ad banner loading in shifts everything below it (including the
        // video slot) down -- neither a scroll nor a resize event, so the
        // docked frame's synced position would otherwise go stale here.
        syncLightboxDockPosition();
      });
    }

    if (videoRef) {
      var slot = document.getElementById("lightboxVideoSlot");
      if (reuseFrame) {
        dockLightboxVideoFrame(slot);
      } else {
        lightboxVideoFrameEl = createLightboxVideoFrame();
        lightboxVideoFrameRowNum = row.rowNum;
        dockLightboxVideoFrame(slot);
        var rowNumAtOpen = row.rowNum;
        var fallbackUrl = row.youtube || row.vimeo;
        createVideoPlayer("lightboxPipPlayerTarget", videoRef, {
          autoplay: loadAutoplayPref(),
          controls: true,
          isStale: function () { return lightboxVideoFrameRowNum !== rowNumAtOpen; },
          onError: function () {
            destroyLightboxVideoFrame();
            showLightboxVideoFallback(fallbackUrl);
          },
          onReady: function (player) { state.lightboxPlayer = player; },
          onPlay: deferOldPip ? function () { discardOldLightboxPip(); } : undefined
        });
      }
    } else if (deferOldPip) {
      // No video for this entry -- nothing to defer the old floating one
      // to, so just stop it outright instead of leaving it stuck playing.
      discardOldLightboxPip();
    }
  }

  function closeLightbox() {
    // Not just "is the modal open" -- a PIP-detached video keeps playing
    // (and its frame keeps floating) after the modal itself already went
    // hidden (see softCloseLightboxToPip()/lightboxPipDetached below), so
    // a caller like openTVModal() that only ever sees els.lightbox.hidden
    // === true would otherwise skip tearing that down entirely, leaving
    // the old floating player/frame alive and overlapping on top of
    // whatever opens next (confirmed: this is what broke TV Mode after
    // backdrop-clicking a playing video into PIP and then opening it).
    if (els.lightbox.hidden && !lightboxPipDetached) return;
    hideCardPreviewPopup();
    destroyLightboxVideoFrame();
    destroyProfileLightboxMap();
    if (lightboxAdController) { lightboxAdController.stop(); lightboxAdController = null; }
    if (commentsUnsub) { commentsUnsub(); commentsUnsub = null; }
    els.spotlightSidebar.classList.remove("is-hidden-for-lightbox");
    els.lightbox.hidden = true;
    els.lightboxContent.innerHTML = "";
    hideLightboxReportMenu();
    state.lightboxRowNum = null;
    state.lightboxProfileUid = null;
    document.title = DEFAULT_TITLE;
    unlockBodyScroll();
  }

  // ---- Lightbox video mini player (PIP) --------------------------------
  // The video frame is a PERMANENT direct child of document.body (created
  // once per video, never reparented) instead of a normal descendant of
  // .lightboxContent -- moving a cross-origin YouTube/Vimeo iframe to a
  // new DOM parent reloads it (confirmed directly against the YouTube
  // IFrame API: currentTime resets to 0 and playback drops to buffering,
  // even with the exact same iframe node and an unchanged src -- moving it
  // is simply not an option if playback has to stay continuous). While
  // "docked" (the normal state), its position:fixed coordinates are synced
  // in JS to an inert placeholder slot's own on-screen position, so it
  // LOOKS embedded in the lightbox without actually being a DOM descendant
  // of anything that could hide/rebuild/move it. Two ways into PIP:
  //  1. Scrolling the video out of view while the lightbox stays open (long
  //     descriptions/comments make this inevitable) -- the sync target
  //     switches from the placeholder to a fixed corner position. Scrolling
  //     back up switches it back.
  //  2. Clicking the backdrop -- a common misclick, and the one case where
  //     "closing" used to kill playback by accident. The modal itself still
  //     closes back to normal browsing, but since the frame was never a
  //     descendant of it, hiding the modal doesn't touch it -- it just
  //     keeps floating, with its own explicit close (X) as the deliberate
  //     way to actually stop it, and a reopen affordance that re-docks it
  //     into a freshly (re)opened lightbox for the same row without ever
  //     touching the live player.
  var lightboxVideoFrameEl = null;
  var lightboxVideoFrameRowNum = null;
  var lightboxDockSlotEl = null;
  var lightboxPipMode = "docked"; // "docked" | "pip"
  var lightboxPipDetached = false; // true once the lightbox itself has closed out from under a still-playing PIP
  var lightboxDockScrollHandler = null;
  var lightboxDockResizeHandler = null;
  var lightboxDockContentObserver = null;
  // A second, independent frame/player -- only ever populated for the brief
  // window where a DIFFERENT video is opened while an old one is still
  // floating with autoplay off (see openLightbox()): kept alive until the
  // new video actually starts playing, then discarded for real.
  var lightboxOldPipFrameEl = null;
  var lightboxOldPipPlayer = null;

  function createLightboxVideoFrame() {
    var frame = document.createElement("div");
    frame.className = "lightbox-pip-frame";
    frame.id = "lightboxVideoFramePip";
    frame.innerHTML = '<div id="lightboxPipPlayerTarget"></div>';
    document.body.appendChild(frame);
    return frame;
  }

  function destroyLightboxVideoFrame() {
    teardownLightboxDockSync();
    if (state.lightboxPlayer && state.lightboxPlayer.destroy) {
      try { state.lightboxPlayer.destroy(); } catch (e) {}
    }
    state.lightboxPlayer = null;
    if (lightboxVideoFrameEl) { lightboxVideoFrameEl.remove(); lightboxVideoFrameEl = null; }
    lightboxVideoFrameRowNum = null;
    lightboxPipMode = "docked";
    lightboxPipDetached = false;
  }

  function discardOldLightboxPip() {
    if (lightboxOldPipPlayer && lightboxOldPipPlayer.destroy) {
      try { lightboxOldPipPlayer.destroy(); } catch (e) {}
    }
    lightboxOldPipPlayer = null;
    if (lightboxOldPipFrameEl) { lightboxOldPipFrameEl.remove(); lightboxOldPipFrameEl = null; }
  }

  // The close (X), reopen, and mute affordances are real buttons layered
  // over the iframe rather than relying on clicks landing on the frame
  // body itself -- a cross-origin iframe absorbs clicks on its own content,
  // so our own listeners would never see them there. Mute exists because
  // YouTube's own volume control is a hover-flyout that's unusable at mini
  // -player size once the mouse isn't over the speaker icon anymore.
  function ensureLightboxPipControls(frame) {
    if (!frame.querySelector(".lightbox-pip-close")) {
      var closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "lightbox-pip-close";
      closeBtn.setAttribute("aria-label", "Close mini player");
      closeBtn.innerHTML = "&times;";
      closeBtn.addEventListener("click", function (e) { e.stopPropagation(); closeLightboxPip(); });
      frame.appendChild(closeBtn);
    }
    if (!frame.querySelector(".lightbox-pip-reopen")) {
      var reopenBtn = document.createElement("button");
      reopenBtn.type = "button";
      reopenBtn.className = "lightbox-pip-reopen";
      reopenBtn.setAttribute("aria-label", "Reopen full player");
      reopenBtn.textContent = "⤢";
      reopenBtn.addEventListener("click", function (e) { e.stopPropagation(); reopenLightboxFromPip(); });
      frame.appendChild(reopenBtn);
    }
    if (!frame.querySelector(".lightbox-pip-mute")) {
      var muteBtn = document.createElement("button");
      muteBtn.type = "button";
      muteBtn.className = "lightbox-pip-mute";
      muteBtn.setAttribute("aria-label", "Mute or unmute");
      muteBtn.textContent = "🔇";
      muteBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        toggleLightboxPlayerMute(state.lightboxPlayer);
      });
      frame.appendChild(muteBtn);
    }
  }

  // YouTube's player object exposes isMuted()/mute()/unMute() synchronously;
  // Vimeo's exposes getVolume()/setVolume() instead, both promise-based.
  function toggleLightboxPlayerMute(player) {
    if (!player) return;
    if (typeof player.isMuted === "function") {
      if (player.isMuted()) player.unMute(); else player.mute();
    } else if (typeof player.getVolume === "function" && typeof player.setVolume === "function") {
      player.getVolume().then(function (v) { player.setVolume(v > 0 ? 0 : 1); });
    }
  }

  // Keeps the (fixed-position) frame visually locked onto the placeholder
  // slot's current on-screen rect while docked. Also clips the frame against
  // the lightbox panel's own visible bounds -- position:fixed isn't clipped
  // by the panel's overflow:hidden the way a real descendant would be, so
  // without this the video would spill outside the modal while scrolling
  // through the transition zone just before crossing the PIP threshold.
  function syncLightboxDockPosition() {
    if (lightboxPipMode !== "docked" || !lightboxDockSlotEl || !lightboxVideoFrameEl) return;
    var r = lightboxDockSlotEl.getBoundingClientRect();
    var panelR = els.lightboxPanel.getBoundingClientRect();
    var frame = lightboxVideoFrameEl;
    frame.style.top = r.top + "px";
    frame.style.left = r.left + "px";
    frame.style.width = r.width + "px";
    frame.style.height = r.height + "px";
    var clipTop = Math.max(0, panelR.top - r.top);
    var clipBottom = Math.max(0, r.bottom - panelR.bottom);
    frame.style.clipPath = (clipTop || clipBottom) ? "inset(" + clipTop + "px 0 " + clipBottom + "px 0)" : "";
  }

  function enterLightboxPip() {
    var frame = lightboxVideoFrameEl;
    if (!frame || lightboxPipMode === "pip") return;
    lightboxPipMode = "pip";
    ensureLightboxPipControls(frame);
    frame.style.top = frame.style.left = frame.style.width = frame.style.height = frame.style.clipPath = "";
    frame.classList.add("is-pip");
  }

  function exitLightboxPip() {
    var frame = lightboxVideoFrameEl;
    if (!frame || lightboxPipMode !== "pip" || lightboxPipDetached) return;
    lightboxPipMode = "docked";
    frame.classList.remove("is-pip");
    syncLightboxDockPosition();
  }

  // Called once per openLightbox() call (for a video that already has a
  // live frame -- either freshly created or reused from a detached PIP).
  function dockLightboxVideoFrame(slotEl) {
    lightboxDockSlotEl = slotEl;
    lightboxPipMode = "docked";
    lightboxPipDetached = false;
    var frame = lightboxVideoFrameEl;
    frame.classList.remove("is-pip", "is-pip-detached");
    syncLightboxDockPosition();
    teardownLightboxDockSync();
    var threshold = null;
    lightboxDockScrollHandler = function () {
      if (threshold == null) threshold = lightboxDockSlotEl.getBoundingClientRect().height;
      var pastThreshold = els.lightboxPanel.scrollTop > threshold;
      if (pastThreshold && lightboxPipMode !== "pip") enterLightboxPip();
      else if (!pastThreshold && lightboxPipMode === "pip") exitLightboxPip();
      else if (!pastThreshold) syncLightboxDockPosition();
    };
    lightboxDockResizeHandler = function () {
      threshold = null;
      if (lightboxPipMode === "docked") syncLightboxDockPosition();
    };
    els.lightboxPanel.addEventListener("scroll", lightboxDockScrollHandler);
    window.addEventListener("resize", lightboxDockResizeHandler);
    // Catches layout shifts a scroll/resize event wouldn't -- the ad banner
    // (above the slot) loading in async and pushing everything below it
    // down being the main one, but this covers anything else that resizes
    // the lightbox's own content too, without having to chase down every
    // individual cause by hand.
    lightboxDockContentObserver = new ResizeObserver(function () {
      threshold = null;
      if (lightboxPipMode === "docked") syncLightboxDockPosition();
    });
    lightboxDockContentObserver.observe(els.lightboxContent);
  }

  function teardownLightboxDockSync() {
    if (lightboxDockContentObserver) { lightboxDockContentObserver.disconnect(); lightboxDockContentObserver = null; }
    if (lightboxDockScrollHandler) { els.lightboxPanel.removeEventListener("scroll", lightboxDockScrollHandler); lightboxDockScrollHandler = null; }
    if (lightboxDockResizeHandler) { window.removeEventListener("resize", lightboxDockResizeHandler); lightboxDockResizeHandler = null; }
  }

  // Catches the end of .lightbox-panel's own width transition (widen/shrink
  // toggle) so the docked video frame settles at the exact final size
  // instead of whatever applyLightboxSize()'s immediate resync caught
  // mid-transition. A single listener for the panel's whole lifetime, not
  // re-registered per dock -- harmless no-op via syncLightboxDockPosition()'s
  // own guard whenever nothing is actually docked.
  els.lightboxPanel.addEventListener("transitionend", function (e) {
    if (e.propertyName === "max-width") syncLightboxDockPosition();
  });

  // Clicking the backdrop while a video is playing -- treated as a likely
  // misclick rather than a deliberate close, so the video keeps playing as
  // a floating mini player instead of being cut off. Everything closeLightbox()
  // would normally tear down still gets torn down here EXCEPT the frame/
  // player itself and the row/title state it depends on -- those stay live
  // until the mini player's own close (X) is clicked. Safe to just hide
  // els.lightbox here (unlike an earlier version of this feature) since the
  // frame was never a descendant of it in the first place.
  function softCloseLightboxToPip() {
    if (els.lightbox.hidden) return;
    if (!state.lightboxRowNum || !state.lightboxPlayer || !lightboxVideoFrameEl) { dismissTopModal(); return; }
    lightboxPipDetached = true;
    enterLightboxPip();
    // The dock-sync scroll/resize listeners are otherwise still watching
    // the (about to be cleared) lightbox panel and its now-detached slot --
    // harmless per their own guards, but pointless to leave running.
    teardownLightboxDockSync();
    lightboxVideoFrameEl.classList.add("is-pip-detached");
    hideCardPreviewPopup();
    if (lightboxAdController) { lightboxAdController.stop(); lightboxAdController = null; }
    if (commentsUnsub) { commentsUnsub(); commentsUnsub = null; }
    els.spotlightSidebar.classList.remove("is-hidden-for-lightbox");
    els.lightbox.hidden = true;
    els.lightboxContent.innerHTML = ""; // safe -- the video frame lives outside this subtree
    hideLightboxReportMenu();
    unlockBodyScroll();
    // Pops the history entry pushModalHistory() pushed when this lightbox
    // opened, same as a normal close -- closeLightbox() itself no-ops when
    // this cascades into it, since els.lightbox.hidden is already true above.
    dismissTopModal();
  }

  function closeLightboxPip() {
    if (lightboxPipDetached) {
      // Floating over a closed lightbox -- a real, deliberate stop.
      destroyLightboxVideoFrame();
      document.title = DEFAULT_TITLE;
    } else {
      // Still part of an open lightbox (the scroll-triggered flavor) --
      // closing the mini player here means closing the whole lightbox, not
      // just un-PIPing it back to its normal spot.
      dismissTopModal();
    }
  }

  function reopenLightboxFromPip() {
    if (!lightboxPipDetached) return;
    var row = findRowByNum(lightboxVideoFrameRowNum);
    if (row) openLightbox(row); // reuses the still-live frame/player -- see openLightbox()
  }

  // Genres requested/expected but not yet tagged on any existing entry --
  // merged into the submission dropdown below so a submitter can pick one
  // before the catalog has a single example of it. The public genre filter
  // (buildGenreOptions()) intentionally does NOT get these -- it's a
  // browse-by-count list, so an option with zero matching entries there
  // would just be a dead end.
  var SUBMIT_GENRE_EXTRAS = ["Trip-Hop", "OPM"];

  // Populated once real data loads -- same live-derived, always-current
  // lists the filter dropdowns use, so there's no separate static list to
  // maintain here (aside from SUBMIT_GENRE_EXTRAS above).
  function buildSubmitDropdowns(rows) {
    function uniqueSorted(getValues) {
      var seen = {};
      rows.forEach(function (r) {
        getValues(r).forEach(function (v) { if (v) seen[v] = true; });
      });
      return Object.keys(seen).sort(function (a, b) { return a.localeCompare(b); });
    }

    var categories = uniqueSorted(function (r) { return [r.category]; });
    els.submitCategory.innerHTML = '<option value="">Choose…</option>' +
      categories.map(function (c) { return '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + "</option>"; }).join("");

    var genres = uniqueSorted(function (r) { return r.genres || []; }).concat(SUBMIT_GENRE_EXTRAS);
    genres = genres.filter(function (g, i) { return genres.indexOf(g) === i; }).sort(function (a, b) { return a.localeCompare(b); });
    els.submitGenre.innerHTML = '<option value="">Choose…</option>' +
      genres.map(function (g) { return '<option value="' + escapeHtml(g) + '">' + escapeHtml(g) + "</option>"; }).join("");

    // Unlike categories/genres above, countries deliberately does NOT derive
    // from what's already in the catalog -- a country with zero entries so
    // far (e.g. Myanmar) still needs to be pickable by the very first
    // submitter tagging it. Uses the full COUNTRY_CODE_TO_NAME reference
    // list instead, same one normalizeCountry() maps free-text input onto.
    var countries = Object.keys(COUNTRY_CODE_TO_NAME)
      .map(function (code) { return COUNTRY_CODE_TO_NAME[code]; })
      .filter(function (name, i, arr) { return arr.indexOf(name) === i; })
      .sort(function (a, b) { return a.localeCompare(b); });
    els.submitCountry.innerHTML = '<option value="">Choose…</option>' +
      countries.map(function (c) { return '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + "</option>"; }).join("");

    // Admin form's Country/Genres stay free-text inputs (an admin needs to
    // be able to add a value that isn't in the catalog yet) -- these two
    // selects are just a fast-fill shortcut layered on top, same source
    // lists as the public form above.
    var genreOptionsHtml = genres.map(function (g) { return '<option value="' + escapeHtml(g) + '">' + escapeHtml(g) + "</option>"; }).join("");
    els.adminFormGenreSelect.innerHTML = '<option value="">Add an existing genre…</option>' + genreOptionsHtml;

    var countryOptionsHtml = countries.map(function (c) { return '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + "</option>"; }).join("");
    els.adminFormCountrySelect.innerHTML = '<option value="">Choose an existing country…</option>' + countryOptionsHtml;
  }

  els.adminFormCountrySelect.addEventListener("change", function () {
    var value = els.adminFormCountrySelect.value;
    if (!value) return;
    els.adminForm.elements.country.value = value;
    els.adminFormCountrySelect.value = "";
  });

  els.adminFormGenreSelect.addEventListener("change", function () {
    var value = els.adminFormGenreSelect.value;
    if (!value) return;
    var input = els.adminForm.elements.genres;
    var current = input.value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (current.indexOf(value) === -1) current.push(value);
    input.value = current.join(", ");
    els.adminFormGenreSelect.value = "";
  });

  function openSubmitModal() {
    els.submitModal.hidden = false;
    els.submitModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeSubmitModal() {
    if (els.submitModal.hidden) return;
    els.submitModal.hidden = true;
    unlockBodyScroll();
  }

  els.openSubmitBtn.addEventListener("click", openSubmitModal);

  // Its own popup (not a swapped-in section of #submitModal) so it reads
  // unmistakably as "something just happened" after hitting Submit,
  // rather than a content change the submitter might not notice on a
  // long form they've scrolled down. closeSubmitModal()/openSubmitThanksModal()
  // is an internal transition (like the lightbox<->recent-modal pattern
  // elsewhere) -- one popup replacing another, not a real dismiss.
  function openSubmitThanksModal() {
    els.submitThanksModal.hidden = false;
    els.submitThanksModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeSubmitThanksModal() {
    if (els.submitThanksModal.hidden) return;
    els.submitThanksModal.hidden = true;
    unlockBodyScroll();
  }

  els.submitThanksModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  // Same pattern as openSubmitThanksModal() above, for a saved profile --
  // reads as "something just happened" instead of the edit form just
  // quietly swapping back to the browse grid underneath it.
  function openProfileThanksModal() {
    els.profileThanksModal.hidden = false;
    els.profileThanksModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeProfileThanksModal() {
    if (els.profileThanksModal.hidden) return;
    els.profileThanksModal.hidden = true;
    unlockBodyScroll();
  }

  els.profileThanksModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  els.profileThanksBack.addEventListener("click", dismissTopModal);

  // Message board: a docked popout panel (not a lightbox -- it doesn't block
  // the rest of the page, so it isn't part of closeAllModalsHard()/history
  // stacking). Anyone can open it and read; the Firestore listener is only
  // attached the first time it's opened, so signed-out browsing costs nothing.
  // Posting requires sign-in (enforced client-side by hiding the composer,
  // and server-side by the /messages Firestore rules).
  var msgBoardListenerStarted = false;
  var msgBoardLastDocs = [];

  // Admin moderation state -- only populated once an admin opens the board
  // (startMsgBoardModListeners), so signed-out/non-admin visitors never pay
  // for these two extra listeners.
  var msgBoardModListenersStarted = false;
  var msgBoardMutedSet = {};
  var msgBoardBannedSet = {};

  // The current user's own muted/banned status -- watched independently of
  // admin status so the composer can be swapped for an explanation, and kept
  // live so a mute/ban applied mid-session takes effect without a reload.
  var msgBoardOwnStatusUnsub = null;
  var msgBoardOwnMuted = false;
  var msgBoardOwnBanned = false;

  function formatMsgBoardTime(date) {
    if (!date) return "";
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " +
      date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }

  function renderMsgBoardMessages(docs) {
    msgBoardLastDocs = docs;
    if (!docs.length) {
      els.msgBoardMessages.innerHTML = '<p class="msgboard-empty">No messages yet -- say hi!</p>';
      return;
    }
    // Firestore query below orders newest-first (so `limit` keeps the most
    // recent messages); reverse here to display oldest-to-newest, like a
    // normal chat thread.
    var ordered = docs.slice().reverse();
    els.msgBoardMessages.innerHTML = ordered.map(function (doc) {
      var d = doc.data();
      var when = d.createdAt && d.createdAt.toDate ? formatMsgBoardTime(d.createdAt.toDate()) : "";
      var authorName = d.authorName || "Anonymous";
      var admin = "";
      if (adminUiActive() && d.authorUid && d.authorUid !== currentUser.uid) {
        var isMuted = !!msgBoardMutedSet[d.authorUid];
        var isBanned = !!msgBoardBannedSet[d.authorUid];
        var nameAttr = escapeHtml(authorName);
        admin = '<div class="msgboard-admin-controls">' +
          '<button type="button" class="msgboard-admin-delete" data-msgid="' + doc.id + '">Delete</button>' +
          '<button type="button" class="msgboard-admin-mute' + (isMuted ? " is-active" : "") + '" data-uid="' + d.authorUid + '" data-name="' + nameAttr + '">' + (isMuted ? "Unmute" : "Mute") + "</button>" +
          '<button type="button" class="msgboard-admin-ban' + (isBanned ? " is-active" : "") + '" data-uid="' + d.authorUid + '" data-name="' + nameAttr + '">' + (isBanned ? "Unban" : "Ban") + "</button>" +
        "</div>";
      }
      return '<div class="msgboard-message">' +
        '<div class="msgboard-message-meta">' +
          '<span class="msgboard-message-author">' + escapeHtml(authorName) + "</span>" +
          '<span class="msgboard-message-time">' + escapeHtml(when) + "</span>" +
        "</div>" +
        '<div class="msgboard-message-text">' + escapeHtml(d.text || "") + "</div>" +
        admin +
      "</div>";
    }).join("");
    els.msgBoardMessages.scrollTop = els.msgBoardMessages.scrollHeight;
  }

  function startMsgBoardListener() {
    if (msgBoardListenerStarted) return;
    msgBoardListenerStarted = true;
    db.collection("messages").orderBy("createdAt", "desc").limit(50)
      .onSnapshot(function (snap) {
        renderMsgBoardMessages(snap.docs);
      }, function (err) {
        console.error("Message board listener failed:", err);
      });
  }

  // Small collections (one doc per muted/banned user) -- loading them in
  // full into local sets is simpler and cheaper than a per-message existence
  // check, and lets Mute/Ban buttons show the correct Unmute/Unban label.
  function startMsgBoardModListeners() {
    if (msgBoardModListenersStarted) return;
    msgBoardModListenersStarted = true;
    db.collection("mutedUsers").onSnapshot(function (snap) {
      msgBoardMutedSet = {};
      snap.forEach(function (doc) { msgBoardMutedSet[doc.id] = true; });
      renderMsgBoardMessages(msgBoardLastDocs);
    }, function (err) {
      console.error("Muted-users listener failed:", err);
    });
    db.collection("bannedUsers").onSnapshot(function (snap) {
      msgBoardBannedSet = {};
      snap.forEach(function (doc) { msgBoardBannedSet[doc.id] = true; });
      renderMsgBoardMessages(msgBoardLastDocs);
    }, function (err) {
      console.error("Banned-users listener failed:", err);
    });
  }

  function watchMsgBoardOwnStatus() {
    if (msgBoardOwnStatusUnsub) { msgBoardOwnStatusUnsub(); msgBoardOwnStatusUnsub = null; }
    msgBoardOwnMuted = false;
    msgBoardOwnBanned = false;
    if (!currentUser) { updateMsgBoardComposer(); return; }
    var uid = currentUser.uid;
    var unsubMuted = db.collection("mutedUsers").doc(uid).onSnapshot(function (doc) {
      msgBoardOwnMuted = doc.exists;
      updateMsgBoardComposer();
    });
    var unsubBanned = db.collection("bannedUsers").doc(uid).onSnapshot(function (doc) {
      msgBoardOwnBanned = doc.exists;
      updateMsgBoardComposer();
    });
    msgBoardOwnStatusUnsub = function () { unsubMuted(); unsubBanned(); };
  }

  function updateMsgBoardComposer() {
    var blocked = msgBoardOwnBanned || msgBoardOwnMuted;
    els.msgBoardForm.hidden = !currentUser || blocked;
    els.msgBoardSigninNote.hidden = !!currentUser;
    els.msgBoardBlockedNote.hidden = !currentUser || !blocked;
    if (currentUser && blocked) {
      els.msgBoardBlockedNote.textContent = msgBoardOwnBanned
        ? "You've been banned from posting to the message board."
        : "You've been muted and can't post right now.";
    }
  }

  function openMsgBoard() {
    els.msgBoardPanel.hidden = false;
    els.msgBoardTab.setAttribute("aria-expanded", "true");
    startMsgBoardListener();
    if (state.isAdmin) startMsgBoardModListeners();
    updateMsgBoardComposer();
  }

  function closeMsgBoard() {
    if (els.msgBoardPanel.hidden) return;
    els.msgBoardPanel.hidden = true;
    els.msgBoardTab.setAttribute("aria-expanded", "false");
  }

  els.msgBoardTab.addEventListener("click", function () {
    if (els.msgBoardPanel.hidden) openMsgBoard(); else closeMsgBoard();
  });
  els.msgBoardClose.addEventListener("click", closeMsgBoard);

  els.msgBoardSignInBtn.addEventListener("click", function () {
    auth.signInWithPopup(googleProvider).catch(function (err) {
      console.error("Sign-in failed:", err);
    });
  });

  els.msgBoardForm.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!currentUser) return;
    var text = els.msgBoardInput.value.trim();
    if (!text) return;

    var sendBtn = els.msgBoardForm.querySelector("button");
    sendBtn.disabled = true;
    db.collection("messages").add({
      text: text,
      authorUid: currentUser.uid,
      authorName: currentUser.displayName || currentUser.email || "Anonymous",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      els.msgBoardInput.value = "";
    }).catch(function (err) {
      console.error("Posting message failed:", err);
    }).finally(function () {
      sendBtn.disabled = false;
    });
  });

  // Admin moderation actions, delegated since renderMsgBoardMessages()
  // regenerates the message list's innerHTML on every update.
  els.msgBoardMessages.addEventListener("click", function (e) {
    if (!state.isAdmin) return;

    var delBtn = e.target.closest(".msgboard-admin-delete");
    if (delBtn) {
      var msgId = delBtn.getAttribute("data-msgid");
      db.collection("messages").doc(msgId).delete().catch(function (err) {
        console.error("Delete message failed:", err);
        alert("Delete failed: " + err.message);
      });
      return;
    }

    // Restrict/Ban here delegate to setMemberRestricted()/setMemberBanned()
    // (Member Management, further down this file -- function declarations
    // are hoisted, so the call site above the definition is fine) instead
    // of duplicating the mutedUsers/bannedUsers write logic a second time.
    // The onSnapshot listeners just above (startMsgBoardModListeners())
    // already re-render this message list whenever those collections
    // change, so no extra glue is needed here beyond the call itself.
    var muteBtn = e.target.closest(".msgboard-admin-mute");
    if (muteBtn) {
      var muteUid = muteBtn.getAttribute("data-uid");
      var muteName = muteBtn.getAttribute("data-name") || "";
      setMemberRestricted(muteUid, muteName, !msgBoardMutedSet[muteUid]);
      return;
    }

    var banBtn = e.target.closest(".msgboard-admin-ban");
    if (banBtn) {
      var banUid = banBtn.getAttribute("data-uid");
      var banName = banBtn.getAttribute("data-name") || "";
      setMemberBanned(banUid, banName, !msgBoardBannedSet[banUid]);
      return;
    }

  });

  // Two mutually-exclusive mobile views (see styles.css): Home (browse --
  // Latest Submissions, ad banner, Featured) and Search (tabs, search box,
  // filters, results). Home is the default landing state; Search is only
  // entered via the bottom nav's Search button. No-op on desktop, where
  // both sets of sections are always shown regardless. TV Mode is a
  // lightbox (see openTVModal()), not a view -- its bottom-nav button just
  // opens the modal and was never part of this active-view tracking.
  var bottomNavViewButtons = [
    { btn: els.bottomNavHome, view: "home" },
    { btn: els.bottomNavSearch, view: "search" },
    { btn: els.bottomNavFavorites, view: "favorites" }
  ];

  function setMobileView(view) {
    state.mobileView = view;
    document.body.classList.toggle("mobile-view-home", view === "home");
    document.body.classList.toggle("mobile-view-search", view === "search");
    document.body.classList.toggle("mobile-view-favorites", view === "favorites");
    // No bottom-nav slot for Playlists (reached via the hamburger menu
    // instead) -- still a real view, just without its own nav button to
    // highlight.
    document.body.classList.toggle("mobile-view-playlists", view === "playlists");
    document.body.classList.toggle("mobile-view-profiles", view === "profiles");
    document.body.classList.toggle("mobile-view-thumbcheck", view === "thumbcheck");
    document.body.classList.toggle("mobile-view-members", view === "members");
    document.body.classList.toggle("mobile-view-reports", view === "reports");
    document.body.classList.toggle("mobile-view-activitylog", view === "activitylog");
    bottomNavViewButtons.forEach(function (entry) {
      entry.btn.classList.toggle("is-active", entry.view === view);
    });
    updateSearchSelectionBar();
  }

  setMobileView("home");

  els.bottomNavHome.addEventListener("click", function () {
    setMobileView("home");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.bottomNavSearch.addEventListener("click", function () {
    setMobileView("search");
    window.scrollTo({ top: 0, behavior: "smooth" });
    els.search.focus();
  });

  els.bottomNavFavorites.addEventListener("click", function () {
    sharedFavoritesUid = null;
    renderFavoritesStrip(state.rows);
    setMobileView("favorites");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.bottomNavTV.addEventListener("click", openTVModalFresh);

  els.bottomNavSettings.addEventListener("click", openSettingsModal);

  // Desktop's equivalent of the mobile view switch above: Home (default,
  // no class) is the full page exactly as it's always been -- Latest/
  // Featured stay right where they are. Search, Favorites, and TV are
  // dedicated alternate views (see styles.css) reached via the sidebar's
  // Home/Favorites links, the top-bar search bar, or TV Mode's own button
  // (TV Mode itself is a lightbox, not a view -- see openTVModal()).
  function setDesktopView(view) {
    state.desktopView = view;
    document.body.classList.toggle("desktop-view-search", view === "search");
    document.body.classList.toggle("desktop-view-favorites", view === "favorites");
    document.body.classList.toggle("desktop-view-playlists", view === "playlists");
    document.body.classList.toggle("desktop-view-profiles", view === "profiles");
    document.body.classList.toggle("desktop-view-thumbcheck", view === "thumbcheck");
    document.body.classList.toggle("desktop-view-members", view === "members");
    document.body.classList.toggle("desktop-view-reports", view === "reports");
    document.body.classList.toggle("desktop-view-activitylog", view === "activitylog");
    updateSearchSelectionBar();
  }

  els.sidebarHomeBtn.addEventListener("click", function () {
    setDesktopView("home");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.topBarHomeLink.addEventListener("click", function (e) {
    e.preventDefault();
    setDesktopView("home");
    setMobileView("home");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  els.sidebarTVBtn.addEventListener("click", openTVModalFresh);

  els.sidebarFavoritesBtn.addEventListener("click", function () {
    sharedFavoritesUid = null;
    renderFavoritesStrip(state.rows);
    setDesktopView("favorites");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  // Ever-present search bar (YouTube/Spotify-style) replacing the old
  // icon-triggered overlay -- desktop-view-search is now driven purely by
  // "is there a query," so there's no separate open/close state to get
  // stuck in. Focusing the (empty) box still reveals tabs/filters/jump nav
  // immediately, matching the old icon-click behavior, so browsing by
  // tab/letter doesn't require typing first -- and unlike a blur-triggered
  // revert, it STAYS revealed while clicking around that cluster (tabs,
  // filters, jump-nav letters all blur the input too, which would otherwise
  // slam the view back to Home mid-click). The clear (x) button and Escape
  // are the explicit ways back to Home.
  function resetTopBarSearch() {
    els.topBarSearchInput.value = "";
    els.search.value = "";
    state.query = "";
    els.topBarSearchClear.hidden = true;
    setDesktopView("home");
    render();
  }

  els.topBarSearchInput.addEventListener("focus", function () {
    setDesktopView("search");
  });

  var topBarSearchTimer = null;
  els.topBarSearchInput.addEventListener("input", function () {
    els.topBarSearchClear.hidden = !els.topBarSearchInput.value;
    clearTimeout(topBarSearchTimer);
    topBarSearchTimer = setTimeout(function () {
      state.query = els.topBarSearchInput.value.trim();
      if (state.query) state.activeLetter = null;
      els.search.value = state.query; // keep the mobile search box in sync
      setDesktopView("search");
      render();
    }, 120);
  });

  els.topBarSearchInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      els.topBarSearchInput.blur();
    } else if (e.key === "Escape") {
      resetTopBarSearch();
      els.topBarSearchInput.blur();
    }
  });

  els.topBarSearchClear.addEventListener("click", function () {
    // Order matters: focusing fires the focus listener above (which enters
    // search view), so it has to happen BEFORE resetTopBarSearch's own
    // setDesktopView("home") for Home to be the state that actually sticks.
    els.topBarSearchInput.focus();
    resetTopBarSearch();
  });

  els.topBarSettingsBtn.addEventListener("click", openSettingsModal);
  els.topBarAdminBtn.addEventListener("click", openAdminModal);

  // On mobile the sidebar is a fullscreen modal (history-integrated,
  // scroll-locked, auto-closes on item click/outside click/Escape). On
  // desktop it's a persistent rail that just widens/narrows on toggle --
  // no history entry, no scroll lock, and it doesn't auto-collapse just
  // because something inside it was clicked.
  function isMobileHeaderMenu() {
    return window.matchMedia("(max-width: 640px)").matches;
  }

  function closeHeaderMenu() {
    if (!els.headerLinks.classList.contains("is-open")) return;
    els.headerLinks.classList.remove("is-open");
    els.headerMenuBtn.setAttribute("aria-expanded", "false");
    if (isMobileHeaderMenu()) unlockBodyScroll();
  }

  els.headerMenuBtn.addEventListener("click", function () {
    var isOpen = els.headerLinks.classList.contains("is-open");
    if (isOpen) {
      if (isMobileHeaderMenu()) dismissTopModal(); else closeHeaderMenu();
      return;
    }
    els.headerLinks.classList.add("is-open");
    els.headerMenuBtn.setAttribute("aria-expanded", "true");
    refreshNotificationBadge();
    if (isMobileHeaderMenu()) {
      lockBodyScroll();
      pushModalHistory();
    }
  });

  // Desktop's sidebar starts expanded (labels visible) rather than
  // collapsed to an icon rail -- mobile must NOT get this (it would open
  // the fullscreen overlay on every load), so it's set here in JS rather
  // than just adding "is-open" in the HTML.
  if (!isMobileHeaderMenu()) {
    els.headerLinks.classList.add("is-open");
    els.headerMenuBtn.setAttribute("aria-expanded", "true");
  }

  // Closing on any link/button click inside the menu covers navigation,
  // opening a modal, or signing in/out -- all of which should collapse it
  // on mobile (a transient fullscreen overlay). The explicit close (X)
  // button is a dismiss action, so it goes through dismissTopModal() to
  // consume the pushed history entry via a real back navigation, same as
  // the outside-click handler below. Desktop's persistent rail ignores
  // both -- it only opens/closes via the hamburger itself.
  els.headerLinks.addEventListener("click", function (e) {
    if (!isMobileHeaderMenu()) return;
    if (e.target.closest("#headerMenuClose")) {
      dismissTopModal();
      return;
    }
    if (e.target.closest("a, button")) closeHeaderMenu();
  });

  document.addEventListener("click", function (e) {
    if (!isMobileHeaderMenu()) return;
    if (!els.headerLinks.classList.contains("is-open")) return;
    if (e.target.closest("#headerLinks") || e.target.closest("#headerMenuBtn")) return;
    dismissTopModal();
  });

  // Lets external links (e.g. an ad banner) open the submit modal directly,
  // e.g. https://mauimauricio83.github.io/MVG-Library/#submit -- doesn't
  // need state.rows loaded, so it's independent of applyDeepLinkFromHash().
  function applySubmitHash() {
    if (location.hash === "#submit") openSubmitModal();
  }
  window.addEventListener("hashchange", applySubmitHash);
  applySubmitHash();

  // Lets other pages that share site-nav.js's lightweight header (news.html,
  // support.html, the /blog/<slug>/ static pages, ...) deep-link straight
  // into Settings instead of just landing on the homepage -- e.g.
  // index.html?settings=1. Same reasoning as applySubmitHash(): doesn't
  // need auth or state.rows, so it runs unconditionally at load.
  function applySettingsQueryParam() {
    var params = new URLSearchParams(location.search);
    if (params.get("settings") !== "1") return;
    history.replaceState(null, "", location.pathname + location.hash);
    openSettingsModal();
  }
  applySettingsQueryParam();

  // manage-entries.html's Edit/Add/Bulk Import links jump back here rather
  // than duplicating the Add/Edit form or Bulk Import pipeline on that
  // page -- ?admin=edit&row=<rowNum> / ?admin=add / ?admin=bulk. Only
  // called once state.isAdmin is confirmed true (see the admins/{uid}
  // check in onAuthStateChanged), same as applySubmitHash() but query-
  // param- rather than hash-driven since these need an admin check first.
  // Strips the params afterward so a reload doesn't reopen the same view.
  function applyAdminDeepLink() {
    var params = new URLSearchParams(location.search);
    var admin = params.get("admin");
    if (!admin) return;
    history.replaceState(null, "", location.pathname + location.hash);
    if (admin === "menu") {
      // Plain "open the admin panel" deep link -- site-nav.js's Admin
      // menu item (news.html, /blog/<slug>/, ...) points here since those
      // pages have no admin UI of their own to open in place.
      openAdminModal();
    } else if (admin === "edit") {
      var rowNum = params.get("row");
      if (rowNum) openAdminEditForRow(rowNum);
    } else if (admin === "add") {
      state.adminReturnView = "list";
      openAdminModalChrome();
      showAdminForm(null);
    } else if (admin === "bulk") {
      state.adminReturnView = "list";
      openAdminModalChrome();
      showAdminBulk();
      // Intake's "Send N rows to Bulk Import" button (admin-intake.js)
      // stashes its built TSV here before navigating -- showAdminBulk()
      // above always resets the textarea to empty, so this has to run
      // after it, not before. Cleared immediately so a reload of this same
      // URL (already stripped of ?admin=bulk, but a browser back/forward
      // could still land here) doesn't silently repopulate stale rows.
      var pending = sessionStorage.getItem("mvgIntakeBulkPaste");
      if (pending) {
        sessionStorage.removeItem("mvgIntakeBulkPaste");
        els.adminBulkTextarea.value = pending;
        els.adminBulkPreviewBtn.click();
      }
    }
  }

  var THEME_KEY = "mvg-theme";

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    Array.prototype.forEach.call(els.themeToggle.querySelectorAll(".settings-theme-btn"), function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-theme-choice") === theme);
    });
  }

  els.themeToggle.addEventListener("click", function (e) {
    var btn = e.target.closest(".settings-theme-btn");
    if (!btn) return;
    var theme = btn.getAttribute("data-theme-choice");
    try { localStorage.setItem(THEME_KEY, theme); } catch (err) {}
    applyTheme(theme);
  });

  function openRecentModal() {
    renderRecentList(state.rows);
    els.recentModal.hidden = false;
    els.recentModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeRecentModal() {
    if (els.recentModal.hidden) return;
    els.recentModal.hidden = true;
    unlockBodyScroll();
  }

  els.openRecentBtn.addEventListener("click", openRecentModal);

  els.recentModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) {
      dismissTopModal();
      return;
    }
    var item = e.target.closest(".recent-item");
    if (item) {
      var row = findRowByNum(item.getAttribute("data-row"));
      if (row) {
        closeRecentModal();
        openLightbox(row);
      }
    }
  });

  function openPodcastModal() {
    els.podcastModal.hidden = false;
    els.podcastModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  function closePodcastModal() {
    if (els.podcastModal.hidden) return;
    els.podcastModal.hidden = true;
    unlockBodyScroll();
  }

  els.openPodcastBtn.addEventListener("click", openPodcastModal);

  els.podcastModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) {
      dismissTopModal();
    }
  });

  function applyAutoplayToggle(on) {
    Array.prototype.forEach.call(els.autoplayToggle.querySelectorAll(".settings-theme-btn"), function (btn) {
      btn.classList.toggle("is-active", (btn.getAttribute("data-autoplay-choice") === "on") === on);
    });
  }

  els.autoplayToggle.addEventListener("click", function (e) {
    var btn = e.target.closest(".settings-theme-btn");
    if (!btn) return;
    var on = btn.getAttribute("data-autoplay-choice") === "on";
    saveAutoplayPref(on);
    applyAutoplayToggle(on);
  });

  function applyAdminNormieToggle() {
    Array.prototype.forEach.call(els.adminNormieToggle.querySelectorAll(".settings-theme-btn"), function (btn) {
      btn.classList.toggle("is-active", (btn.getAttribute("data-normie-choice") === "on") === state.viewAsNormie);
    });
  }

  // Re-applies visibility of the admin entry points that are live right
  // now; buttons rendered from a data snapshot (comment/message lists,
  // the lightbox admin bar) pick up the new state next time they redraw,
  // same as any other admin UI -- no need to force a redraw of everything.
  function refreshAdminUiVisibility() {
    els.openAdminBtn.hidden = !adminUiActive();
    els.topBarAdminBtn.hidden = !adminUiActive();
    els.sidebarThumbCheckBtn.hidden = !adminUiActive();
    els.sidebarMembersBtn.hidden = !adminUiActive();
    els.sidebarReportsBtn.hidden = !adminUiActive();
    els.sidebarActivityLogBtn.hidden = !adminUiActive();
    if (els.tvAdminEditBtn) els.tvAdminEditBtn.hidden = !adminUiActive();
    if (els.tvAdminDeleteBtn) els.tvAdminDeleteBtn.hidden = !adminUiActive();
    if (els.tvAdminCoverBtn) els.tvAdminCoverBtn.hidden = !adminUiActive();
    if (!els.msgBoardPanel.hidden) renderMsgBoardMessages(msgBoardLastDocs);
  }

  els.adminNormieToggle.addEventListener("click", function (e) {
    var btn = e.target.closest(".settings-theme-btn");
    if (!btn) return;
    state.viewAsNormie = btn.getAttribute("data-normie-choice") === "on";
    saveAdminNormiePref(state.viewAsNormie);
    applyAdminNormieToggle();
    refreshAdminUiVisibility();
  });

  // Site-wide homepage section visibility -- see startSiteConfigListener()
  // for the read side (siteConfig/homepage, live for every visitor). This
  // is the admin-only write side: each toggle just merges its own field so
  // clicking one never clobbers the other's current value.
  function applySiteConfigToggles() {
    Array.prototype.forEach.call(els.adminViewersChoiceToggle.querySelectorAll(".settings-theme-btn"), function (btn) {
      btn.classList.toggle("is-active", (btn.getAttribute("data-visibility-choice") === "hide") === state.hideViewersChoice);
    });
    Array.prototype.forEach.call(els.adminFeaturedToggle.querySelectorAll(".settings-theme-btn"), function (btn) {
      btn.classList.toggle("is-active", (btn.getAttribute("data-visibility-choice") === "hide") === state.hideFeatured);
    });
    Array.prototype.forEach.call(els.adminUnplayableToggle.querySelectorAll(".settings-theme-btn"), function (btn) {
      btn.classList.toggle("is-active", (btn.getAttribute("data-visibility-choice") === "hide") === state.hideUnplayableEntries);
    });
  }

  function saveSiteConfig(patch) {
    els.adminHomepageTogglesStatus.hidden = true;
    db.collection("siteConfig").doc("homepage").set(patch, { merge: true }).catch(function (err) {
      console.error("Site config save failed:", err);
      els.adminHomepageTogglesStatus.textContent = "Couldn't save: " + err.message;
      els.adminHomepageTogglesStatus.className = "admin-status is-error";
      els.adminHomepageTogglesStatus.hidden = false;
    });
  }

  els.adminViewersChoiceToggle.addEventListener("click", function (e) {
    var btn = e.target.closest(".settings-theme-btn");
    if (!btn) return;
    state.hideViewersChoice = btn.getAttribute("data-visibility-choice") === "hide";
    applySiteConfigToggles();
    saveSiteConfig({ hideViewersChoice: state.hideViewersChoice });
  });

  els.adminFeaturedToggle.addEventListener("click", function (e) {
    var btn = e.target.closest(".settings-theme-btn");
    if (!btn) return;
    state.hideFeatured = btn.getAttribute("data-visibility-choice") === "hide";
    applySiteConfigToggles();
    saveSiteConfig({ hideFeatured: state.hideFeatured });
  });

  els.adminUnplayableToggle.addEventListener("click", function (e) {
    var btn = e.target.closest(".settings-theme-btn");
    if (!btn) return;
    state.hideUnplayableEntries = btn.getAttribute("data-visibility-choice") === "hide";
    applySiteConfigToggles();
    saveSiteConfig({ hideUnplayableEntries: state.hideUnplayableEntries });
    if (state.rows.length) renderLatestStrip(state.rows);
  });

  function applyVoterNameToggle() {
    Array.prototype.forEach.call(els.voterNameToggle.querySelectorAll(".settings-theme-btn"), function (btn) {
      btn.classList.toggle("is-active", (btn.getAttribute("data-vote-name-choice") === "on") === showVoterName);
    });
  }

  els.voterNameToggle.addEventListener("click", function (e) {
    var btn = e.target.closest(".settings-theme-btn");
    if (!btn || !currentUser) return;
    showVoterName = btn.getAttribute("data-vote-name-choice") === "on";
    applyVoterNameToggle();
    db.collection("users").doc(currentUser.uid).set({ showVoterName: showVoterName }, { merge: true }).catch(function (err) {
      console.error("Saving vote-name preference failed:", err);
    });
  });

  function applyUsernameSettingsField() {
    els.usernameInput.value = currentUsername || "";
  }

  function applyVoteCreditsField() {
    els.voteCreditsBalance.textContent = voteCredits;
  }

  // Sends the user to Lemon Squeezy Checkout for the chosen bundle (see
  // WALLET_BUNDLES in functions/index.js -- price/credit amounts are
  // decided server-side, the client only picks a bundle id). Lemon
  // Squeezy has no cancel_url concept the way Stripe Checkout did --
  // closing the checkout without paying just does nothing, no redirect
  // back here. Successful payment does redirect back (see the
  // walletPurchase handling near auth.onAuthStateChanged below); the
  // actual credit isn't applied by that redirect though -- the
  // lemonSqueezyWebhook Function does it asynchronously once Lemon
  // Squeezy confirms payment.
  els.walletBuyButtons.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-wallet-bundle]");
    if (!btn || !currentUser) return;
    var bundle = btn.getAttribute("data-wallet-bundle");
    var buttons = els.walletBuyButtons.querySelectorAll("button");
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    els.voteStatus.hidden = true;
    var baseUrl = location.origin + location.pathname;
    functionsClient.httpsCallable("createWalletCheckout")({
      bundle: bundle,
      successUrl: baseUrl + "?walletPurchase=success"
    }).then(function (result) {
      location.href = result.data.url;
    }).catch(function (err) {
      console.error("Starting checkout failed:", err);
      els.voteStatus.textContent = "Couldn't start checkout: " + err.message;
      els.voteStatus.className = "settings-status is-error";
      els.voteStatus.hidden = false;
      Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
    });
  });

  // Doc ID in the usernames/ claim registry -- lowercased, so "Maui" and
  // "maui" collide instead of both being claimable.
  function usernameKey(raw) {
    return raw.trim().toLowerCase();
  }

  // Claims (or re-claims, on a rename) a username via a transaction, so two
  // people racing to grab the same one can't both succeed -- whichever
  // commits first wins, the other's transaction retries, sees the doc now
  // belongs to someone else, and fails with "taken" instead of silently
  // overwriting. Releases the previous claim (if any) in the same
  // transaction so a renamed-away-from username becomes available again
  // immediately, not orphaned.
  function saveUsername(rawValue) {
    var trimmed = rawValue.trim();
    if (trimmed.length < 3 || trimmed.length > 30) return Promise.reject(new Error("Usernames are 3-30 characters."));
    if (!/^[A-Za-z0-9_]+$/.test(trimmed)) return Promise.reject(new Error("Letters, numbers, and underscores only."));

    var key = usernameKey(trimmed);
    var oldKey = currentUsername ? usernameKey(currentUsername) : null;
    var userRef = db.collection("users").doc(currentUser.uid);
    var newRef = db.collection("usernames").doc(key);

    if (key === oldKey) {
      // Same handle, just a possible casing change -- no claim to move.
      return Promise.all([
        userRef.set({ username: trimmed }, { merge: true }),
        newRef.set({ uid: currentUser.uid, display: trimmed }, { merge: true })
      ]).then(function () { currentUsername = trimmed; });
    }

    // Client-side pre-check purely for a clean error message -- the real
    // enforcement is firestore.rules' usernames/{key} create rule (an
    // admin can still claim a reserved one, that rule allows it; this
    // pre-check would otherwise block an admin's own attempt too, so it's
    // skipped for admins).
    var reservedCheck = state.isAdmin
      ? Promise.resolve(null)
      : db.collection("reservedUsernames").doc(key).get();

    return reservedCheck.then(function (reservedDoc) {
      if (reservedDoc && reservedDoc.exists) throw new Error("That username is reserved.");
      return db.runTransaction(function (tx) {
        return tx.get(newRef).then(function (newDoc) {
          if (newDoc.exists && newDoc.data().uid !== currentUser.uid) {
            throw new Error("That username's taken -- try another.");
          }
          tx.set(newRef, { uid: currentUser.uid, display: trimmed });
          if (oldKey) tx.delete(db.collection("usernames").doc(oldKey));
          tx.set(userRef, { username: trimmed }, { merge: true });
        });
      });
    }).then(function () { currentUsername = trimmed; });
  }

  els.usernameSaveBtn.addEventListener("click", function () {
    if (!currentUser) return;
    els.usernameSaveBtn.disabled = true;
    saveUsername(els.usernameInput.value).then(function () {
      applyUsernameSettingsField();
      els.settingsStatus.textContent = "Username saved.";
      els.settingsStatus.className = "settings-status";
      els.settingsStatus.hidden = false;
    }).catch(function (err) {
      els.settingsStatus.textContent = err.message;
      els.settingsStatus.className = "settings-status is-error";
      els.settingsStatus.hidden = false;
    }).finally(function () {
      els.usernameSaveBtn.disabled = false;
    });
  });

  // Prompted once, right after the first sign-in that has no username yet
  // (see syncFromFirestore()) -- skippable, and settable/changeable anytime
  // after in Settings regardless of whether it was skipped here.
  function openUsernamePromptModal() {
    if (usernamePromptShown) return;
    usernamePromptShown = true;
    els.usernameModalInput.value = "";
    els.usernameModalStatus.hidden = true;
    els.usernameModal.hidden = false;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeUsernamePromptModal() {
    if (els.usernameModal.hidden) return;
    els.usernameModal.hidden = true;
    unlockBodyScroll();
  }

  els.usernameModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) closeUsernamePromptModal();
  });
  els.usernameModalSkipBtn.addEventListener("click", closeUsernamePromptModal);

  els.usernameModalSaveBtn.addEventListener("click", function () {
    if (!currentUser) return;
    els.usernameModalSaveBtn.disabled = true;
    saveUsername(els.usernameModalInput.value).then(function () {
      applyUsernameSettingsField();
      closeUsernamePromptModal();
    }).catch(function (err) {
      els.usernameModalStatus.textContent = err.message;
      els.usernameModalStatus.className = "settings-status is-error";
      els.usernameModalStatus.hidden = false;
    }).finally(function () {
      els.usernameModalSaveBtn.disabled = false;
    });
  });

  function openSettingsModal() {
    els.settingsSyncNote.hidden = !currentUser;
    els.favoritesSyncNote.hidden = !currentUser;
    els.settingsStatus.hidden = true;
    els.voterNameRow.hidden = !currentUser;
    els.usernameRow.hidden = !currentUser;
    applyVoterNameToggle();
    applyUsernameSettingsField();
    var currentTheme = document.documentElement.getAttribute("data-theme") || "dark";
    applyTheme(currentTheme);
    applyAutoplayToggle(loadAutoplayPref());
    els.adminNormieRow.hidden = !state.isAdmin;
    applyAdminNormieToggle();
    renderGenrePickGrid(els.settingsGenrePickGrid);
    els.settingsModal.hidden = false;
    els.settingsModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeSettingsModal() {
    if (els.settingsModal.hidden) return;
    els.settingsModal.hidden = true;
    unlockBodyScroll();
  }

  els.openSettingsBtn.addEventListener("click", openSettingsModal);

  // ---- Vote modal (public) ------------------------------------------------
  // Open to any catalog video, not an admin-curated shortlist, and votes
  // are repeatable -- the same person can vote for the same video more
  // than once (ties into the original "vote by giving a dollar" idea,
  // where more dollars later means more votes for that pick). Two earlier
  // designs -- admin-picks-5-per-round, then one-vote-total-per-person --
  // were both replaced with this before either went live. Free right now
  // -- casting a vote is just a Firestore write, no payment involved yet.
  var voteLeaderboardUnsub = null;

  // Each click writes a new, immutable voteEvents doc (never overwrites
  // one) -- functions/index.js is what turns a stream of these into
  // videoVotes' count/topVoter/latestVoter. displayName is only attached
  // if the voter has opted in (Settings -> "Show my name on videos I vote
  // for") -- omitted entirely otherwise, so an opted-out vote still counts
  // toward every number but never surfaces a name anywhere.
  function castVote(row) {
    var doc = {
      uid: currentUser.uid,
      rowNum: row.rowNum,
      artist: row.artist || "",
      song: row.song || "",
      thumb: getRowThumbUrl(row) || "",
      votedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (showVoterName) doc.displayName = currentUsername || currentUser.displayName || currentUser.email || "Someone";
    return db.collection("voteEvents").add(doc);
  }

  // Quick one-click vote right from a video's own lightbox -- same
  // castVote() as the Vote modal's search results. Briefly flashes
  // "Voted!" for feedback since there's no persistent on/off state to
  // reflect anymore (a vote here doesn't replace any previous one).
  function lightboxVoteBtnHtml(row) {
    return '<button type="button" class="lightbox-vote-btn" data-rownum="' + escapeHtml(row.rowNum) + '" title="Vote for this video" aria-label="Vote for this video">Vote</button>';
  }

  function flashVoteBtn(btn) {
    var original = btn.textContent;
    btn.textContent = "Voted!";
    btn.classList.add("is-active");
    setTimeout(function () {
      btn.textContent = original;
      btn.classList.remove("is-active");
    }, 1200);
  }

  // Shared by every one-click Vote button that isn't the Vote modal's own
  // search results (lightbox, Viewer's Choice cards, Latest Submissions
  // cards) -- prompts sign-in first if needed, same as the lightbox
  // button always did, so a signed-out visitor can still vote in one
  // click instead of hitting a dead end.
  function voteForRowNum(rowNum, btn) {
    var row = findRowByNum(rowNum);
    if (!row) return;
    btn.disabled = true;
    var afterSignIn = currentUser ? Promise.resolve() : auth.signInWithPopup(googleProvider);
    afterSignIn.then(function () {
      return castVote(row);
    }).then(function () {
      flashVoteBtn(btn);
    }).catch(function (err) {
      console.error("Vote failed:", err);
    }).finally(function () {
      btn.disabled = false;
    });
  }

  // Same light-blue/black/bold treatment on both Viewer's Choice and
  // Latest Submissions thumbnails (see .media-vote-btn in styles.css) --
  // a shared markup generator so both call sites stay in sync. The two
  // placements differ though: Latest Submissions overlays it on the
  // thumbnail's bottom-right corner (extraClass "media-vote-btn--overlay"),
  // Viewer's Choice sits it inline on the title's own line instead.
  function mediaVoteBtnHtml(rowNum, extraClass) {
    var cls = "media-vote-btn" + (extraClass ? " " + extraClass : "");
    return '<button type="button" class="' + cls + '" data-vote-rownum="' + escapeHtml(rowNum) + '" title="Vote for this video" aria-label="Vote for this video">Vote</button>';
  }

  function renderVoteSearchResults() {
    var query = els.voteSearchInput.value.trim().toLowerCase();
    if (!query) { els.voteSearchResults.innerHTML = ""; return; }
    var rows = state.rows.filter(function (r) {
      return hasVideo(r) && (r.artist + " " + r.song + " " + (r.director || "")).toLowerCase().indexOf(query) !== -1;
    }).slice(0, 25);
    if (!rows.length) { els.voteSearchResults.innerHTML = '<p class="admin-empty">No matches.</p>'; return; }
    els.voteSearchResults.innerHTML = rows.map(function (r) {
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(r.artist) + " — " + escapeHtml(r.song) + "</div>" +
            '<div class="admin-row-sub">' + (r.director ? escapeHtml(r.director) : "") + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-vote-cast="' + escapeHtml(r.rowNum) + '"' + (!currentUser ? " disabled" : "") + ">Vote</button>" +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function voterLineHtml(label, voter) {
    if (!voter || !voter.displayName) return "";
    return '<div class="viewers-choice-voter">' + label + ": " + escapeHtml(voter.displayName) + (voter.count ? " (" + voter.count + ")" : "") + "</div>";
  }

  function renderVoteLeaderboard(rows) {
    if (!rows.length) { els.voteLeaderboard.innerHTML = '<p class="admin-empty">No votes yet -- be the first.</p>'; return; }
    els.voteLeaderboard.innerHTML = rows.map(function (v, i) {
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">#' + (i + 1) + " -- " + escapeHtml(v.artist) + " — " + escapeHtml(v.song) + "</div>" +
            '<div class="admin-row-sub">' + (v.count || 0) + " vote" + ((v.count || 0) === 1 ? "" : "s") + "</div>" +
            voterLineHtml("Top voter", v.topVoter) +
            voterLineHtml("Latest vote", v.latestVoter) +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function openVoteModal() {
    els.voteModal.hidden = false;
    lockBodyScroll();
    pushModalHistory();
    els.voteStatus.hidden = true;
    els.voteSearchInput.value = "";
    els.voteSearchResults.innerHTML = "";
    els.voteSignInPrompt.hidden = !!currentUser;
    if (voteLeaderboardUnsub) voteLeaderboardUnsub();
    voteLeaderboardUnsub = db.collection("videoVotes").orderBy("count", "desc").limit(10)
      .onSnapshot(function (snap) {
        renderVoteLeaderboard(snap.docs.map(function (doc) { return doc.data(); }));
      }, function (err) {
        console.error("Vote leaderboard load failed:", err);
        els.voteStatus.textContent = "Couldn't load voting right now.";
        els.voteStatus.className = "settings-status is-error";
        els.voteStatus.hidden = false;
      });

    els.voteCreditsRow.hidden = !currentUser;
    applyVoteCreditsField();
    if (walletPurchaseResult === "success") {
      els.voteStatus.textContent = "Payment received -- your vote credits will appear shortly.";
      els.voteStatus.className = "settings-status";
      els.voteStatus.hidden = false;
    }
    walletPurchaseResult = null;
    // Live for as long as the Vote modal stays open so a webhook-applied
    // credit (see lemonSqueezyWebhook in functions/index.js) shows up
    // here without needing a reload -- syncFromFirestore() itself only
    // ever does a one-time read, on sign-in.
    if (currentUser && !voteCreditsUnsub) {
      voteCreditsUnsub = db.collection("users").doc(currentUser.uid).onSnapshot(function (doc) {
        var remote = doc.exists ? doc.data() : {};
        voteCredits = typeof remote.voteCredits === "number" ? remote.voteCredits : 0;
        applyVoteCreditsField();
      });
    }
  }

  function closeVoteModal() {
    if (els.voteModal.hidden) return;
    els.voteModal.hidden = true;
    unlockBodyScroll();
    if (voteLeaderboardUnsub) { voteLeaderboardUnsub(); voteLeaderboardUnsub = null; }
    if (voteCreditsUnsub) { voteCreditsUnsub(); voteCreditsUnsub = null; }
  }

  els.topBarVoteBtn.addEventListener("click", openVoteModal);
  els.voteClose.addEventListener("click", closeVoteModal);
  els.voteModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) closeVoteModal();
  });

  els.voteSignInBtn.addEventListener("click", function () {
    auth.signInWithPopup(googleProvider).catch(function (err) {
      console.error("Sign-in failed:", err);
    });
  });

  els.voteSearchInput.addEventListener("input", renderVoteSearchResults);

  els.voteSearchResults.addEventListener("click", function (e) {
    var castBtn = e.target.closest("[data-vote-cast]");
    if (!castBtn || castBtn.disabled || !currentUser) return;
    var row = findRowByNum(castBtn.getAttribute("data-vote-cast"));
    if (!row) return;
    castBtn.disabled = true;
    castVote(row).then(function () {
      flashVoteBtn(castBtn);
    }).catch(function (err) {
      console.error("Vote failed:", err);
      els.voteStatus.textContent = "Vote failed: " + err.message;
      els.voteStatus.className = "settings-status is-error";
      els.voteStatus.hidden = false;
    }).finally(function () {
      castBtn.disabled = false;
    });
  });

  els.settingsModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  els.clearRecentBtn.addEventListener("click", function () {
    try {
      localStorage.removeItem(RECENT_KEY);
    } catch (e) {}
    // pushToFirestore() sends the now-empty list, so the account copy is
    // cleared too rather than resurrecting the history on next sign-in.
    pushToFirestore();
    renderRecentList(state.rows);
    els.settingsStatus.textContent = "Recently Viewed history cleared.";
    els.settingsStatus.hidden = false;
  });

  els.clearFavoritesBtn.addEventListener("click", function () {
    saveFavorites([]);
    // pushToFirestore() sends the now-empty list, so the account copy is
    // cleared too rather than resurrecting the favorites on next sign-in.
    pushToFirestore();
    renderFavoritesStrip(state.rows);
    els.settingsStatus.textContent = "Favorites cleared.";
    els.settingsStatus.hidden = false;
  });

  // Shared by both share buttons -- Settings' original one, and the
  // favoritesShareBtn beside Play All on the Favorites page itself, which
  // is the more discoverable spot for it (see task: "should be visible as
  // a button beside play all").
  function updateShareButtons() {
    var sharing = isSharingFavorites();
    els.shareFavoritesBtn.textContent = sharing ? "Stop sharing" : "Get link";
    els.favoritesShareBtn.textContent = sharing ? "Stop sharing" : "Share Favorites";
  }
  updateShareButtons();

  function toggleShareFavorites(showStatus) {
    if (!currentUser) {
      showStatus("Sign in to share your favorites.");
      return;
    }

    if (isSharingFavorites()) {
      try { localStorage.setItem(SHARE_FAVORITES_KEY, "0"); } catch (e) {}
      deletePublicFavorites();
      updateShareButtons();
      showStatus("Sharing turned off.");
      return;
    }

    try { localStorage.setItem(SHARE_FAVORITES_KEY, "1"); } catch (e) {}
    pushPublicFavorites();
    updateShareButtons();

    var link = location.origin + location.pathname + "#favs-" + currentUser.uid;
    var announce = function (copied) {
      showStatus((copied ? "Link copied: " : "Your link: ") + link);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(function () { announce(true); }).catch(function () { announce(false); });
    } else {
      announce(false);
    }
  }

  els.shareFavoritesBtn.addEventListener("click", function () {
    toggleShareFavorites(function (msg) {
      els.settingsStatus.textContent = msg;
      els.settingsStatus.hidden = false;
    });
  });

  els.favoritesShareBtn.addEventListener("click", function () {
    toggleShareFavorites(function (msg) {
      els.favoritesShareStatus.textContent = msg;
      els.favoritesShareStatus.hidden = false;
    });
  });

  // ---- Admin panel (Manage Entries) ----------------------------------
  // Reads live from Firestore's `videos` collection (not the public
  // snapshot -- see Phase 5) so admin edits are visible immediately.
  // Firestore security rules restrict `videos` read/write to signed-in
  // users present in the `admins` collection; state.isAdmin here only
  // controls UI visibility, it isn't itself a security boundary.

  function openAdminModalChrome() {
    els.adminModal.hidden = false;
    els.adminModal.querySelector(".lightbox-panel").scrollTop = 0;
    lockBodyScroll();
    pushModalHistory();
  }

  // Opens the modal onto the landing chooser -- deliberately does NOT load
  // anything. Full browse/search of the `videos` collection now lives on
  // manage-entries.html; Add Entry and Bulk Import reserve fresh IDs via
  // meta/counters instead of scanning for the max, so they don't need it
  // loaded at all.
  function openAdminModal() {
    state.adminReturnView = "landing";
    els.adminLandingStatus.hidden = true;
    showAdminLanding();
    openAdminModalChrome();
    refreshAdminLandingBadges();
  }

  function showAdminLanding() {
    if (adminChannelScheduleTimer) { clearInterval(adminChannelScheduleTimer); adminChannelScheduleTimer = null; }
    stopAdminChannelPreview();
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminSuggestionsView.hidden = true;
    els.adminVerificationsView.hidden = true;
    els.adminBlogListView.hidden = true;
    els.adminChannelView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = true;
    els.adminUsernamesView.hidden = true;
    els.adminLandingView.hidden = false;
  }

  function showAdminBlogList() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminSuggestionsView.hidden = true;
    els.adminVerificationsView.hidden = true;
    els.adminChannelView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = true;
    els.adminUsernamesView.hidden = true;
    els.adminBlogListView.hidden = false;
  }

  function showAdminSuggestions() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminVerificationsView.hidden = true;
    els.adminChannelView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = true;
    els.adminUsernamesView.hidden = true;
    els.adminSuggestionsView.hidden = false;
  }

  function showAdminVerifications() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminSuggestionsView.hidden = true;
    els.adminChannelView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = true;
    els.adminUsernamesView.hidden = true;
    els.adminVerificationsView.hidden = false;
  }

  function showAdminChannelView() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminSuggestionsView.hidden = true;
    els.adminVerificationsView.hidden = true;
    els.adminBlogListView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = true;
    els.adminUsernamesView.hidden = true;
    els.adminChannelView.hidden = false;
  }

  function showAdminVoteRoundsView() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminSuggestionsView.hidden = true;
    els.adminVerificationsView.hidden = true;
    els.adminBlogListView.hidden = true;
    els.adminChannelView.hidden = true;
    els.adminVoteRoundsView.hidden = false;
  }

  function showAdminGraphicsView() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminSuggestionsView.hidden = true;
    els.adminVerificationsView.hidden = true;
    els.adminBlogListView.hidden = true;
    els.adminChannelView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = false;
  }

  function showAdminUsernamesView() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminSuggestionsView.hidden = true;
    els.adminVerificationsView.hidden = true;
    els.adminBlogListView.hidden = true;
    els.adminChannelView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = true;
    els.adminUsernamesView.hidden = false;
  }

  // ---- Submissions queue ----------------------------------------------
  // The public form saves here as well as to the Google Sheet. Each pending
  // submission is checked automatically, then approved with one click.
  var SUBMISSION_FIELDS = ["artist", "song", "youtube", "vimeo", "director", "category", "year", "country",
    "description", "flavorTextOverride", "genre", "releaseDate", "producer", "dp", "editor", "choreographer", "studio"];
  var adminSubmissions = []; // {id, data, problems}

  function saveSubmissionToQueue(formData) {
    var doc = {};
    SUBMISSION_FIELDS.forEach(function (key) { doc[key] = String(formData.get(key) || "").trim(); });
    doc.submitterEmail = String(formData.get("email") || "").trim();
    doc.status = "pending";
    doc.createdAt = firebase.firestore.FieldValue.serverTimestamp();
    // Firestore retries forever while offline instead of rejecting, which
    // would leave the form hanging.
    return Promise.race([
      db.collection("submissions").add(doc),
      new Promise(function (resolve, reject) { setTimeout(function () { reject(new Error("Timed out")); }, 15000); })
    ]);
  }

  function submissionResolution(status, rowNum) {
    var patch = { status: status, resolvedAt: firebase.firestore.FieldValue.serverTimestamp() };
    if (rowNum) patch.rowNum = rowNum;
    return patch;
  }

  function submissionVideoKey(row) {
    var ref = getRowVideoRef(row);
    return ref ? ref.provider + ":" + ref.id : "";
  }

  function submissionTitleKey(row) {
    return (String(row.artist || "").trim() + "|" + String(row.song || "").trim()).toLowerCase();
  }

  function submissionToEntry(data) {
    var entry = { submitterEmail: data.submitterEmail || "" };
    SUBMISSION_FIELDS.forEach(function (key) { if (key !== "genre") entry[key] = data[key] || ""; });
    entry.genres = data.genre ? [data.genre] : [];
    entry.country = normalizeCountry(entry.country);
    entry.releaseDate = fixReleaseDate(entry.releaseDate);
    // Drops tracking/playlist parameters, and files the link by provider.
    var ref = getRowVideoRef(entry);
    if (ref) {
      entry.youtube = ref.provider === "youtube" ? "https://www.youtube.com/watch?v=" + ref.id : "";
      if (ref.provider === "vimeo" && !extractVimeoId(entry.vimeo)) entry.vimeo = data.youtube;
    }
    return entry;
  }

  // Resolves to a problem description, or "" if the link looks fine. A
  // network failure is reported too -- "Approve all ready" must not treat
  // an unchecked link as a good one.
  function checkSubmissionLink(entry) {
    var ref = getRowVideoRef(entry);
    if (!ref) return Promise.resolve("No usable YouTube or Vimeo link");
    var url = ref.provider === "youtube"
      ? "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + ref.id)
      : "https://vimeo.com/api/oembed.json?url=" + encodeURIComponent(entry.vimeo);
    return fetch(url).then(function (res) {
      if (res.ok) return "";
      if (res.status === 401 || res.status === 403) return "Video is private or blocks embedding";
      if (res.status === 400 || res.status === 404) return "Video not found";
      return "Couldn't check the link (HTTP " + res.status + ")";
    }).catch(function () { return "Couldn't check the link"; });
  }

  function goAdminSubmissions() {
    showAdminLanding();
    els.adminLandingView.hidden = true;
    els.adminSubmissionsView.hidden = false;
    return loadSubmissions();
  }

  function setSubmissionsStatus(text, isError) {
    els.adminSubmissionsStatus.textContent = text;
    els.adminSubmissionsStatus.className = "admin-status" + (isError ? " is-error" : "");
    els.adminSubmissionsStatus.hidden = !text;
  }

  // Duplicates are matched against the published catalog plus anything
  // approved this session (state.rows is only as fresh as the page load).
  var approvedThisSession = [];

  function loadSubmissions(doneText) {
    setSubmissionsStatus("Loading and checking…");
    els.adminSubmissionsApproveAllBtn.disabled = true;
    els.adminSubmissionsList.innerHTML = "";
    return db.collection("submissions").where("status", "==", "pending").get().then(function (snap) {
      var byVideo = {}, byTitle = {};
      state.rows.concat(approvedThisSession).forEach(function (row) {
        var v = submissionVideoKey(row);
        if (v) byVideo[v] = "Already in the catalog (#" + row.rowNum + ")";
        byTitle[submissionTitleKey(row)] = "Same artist and song as #" + row.rowNum;
      });
      var items = snap.docs.map(function (doc) {
        return { id: doc.id, entry: submissionToEntry(doc.data()), createdAt: doc.data().createdAt };
      }).sort(function (a, b) {
        return (a.createdAt ? a.createdAt.toMillis() : 0) - (b.createdAt ? b.createdAt.toMillis() : 0);
      });
      return Promise.all(items.map(function (item) {
        var problems = [];
        var v = submissionVideoKey(item.entry), t = submissionTitleKey(item.entry);
        var dupe = (v && byVideo[v]) || byTitle[t];
        if (dupe) problems.push(dupe);
        if (v && !byVideo[v]) byVideo[v] = "Submitted more than once";
        if (!byTitle[t]) byTitle[t] = "Submitted more than once";
        var missing = ["director", "category", "year", "country"].filter(function (key) { return !item.entry[key]; });
        if (missing.length) problems.push("Missing " + missing.join(", "));
        if (item.entry.year && !/^(19|20)\d\d$/.test(item.entry.year)) problems.push("Check the year");
        if (/https?:/i.test(item.entry.director)) problems.push("Director looks like a link");
        return checkSubmissionLink(item.entry).then(function (linkProblem) {
          if (linkProblem) problems.push(linkProblem);
          item.problems = problems;
          return item;
        });
      }));
    }).then(function (items) {
      adminSubmissions = items;
      renderSubmissions();
      updateAdminBadge(els.adminSubmissionsBadge, items.length);
      setSubmissionsStatus(doneText || "");
    }).catch(function (err) {
      console.error("Loading submissions failed:", err);
      setSubmissionsStatus("Couldn't load submissions: " + err.message, true);
    });
  }

  function readySubmissions() {
    return adminSubmissions.filter(function (item) { return !item.problems.length; });
  }

  function renderSubmissions() {
    var ready = readySubmissions().length;
    els.adminSubmissionsApproveAllBtn.disabled = !ready;
    els.adminSubmissionsApproveAllBtn.textContent = "Approve all ready (" + ready + ")";
    if (!adminSubmissions.length) {
      els.adminSubmissionsList.innerHTML = '<p class="admin-empty">No submissions waiting.</p>';
      return;
    }
    els.adminSubmissionsList.innerHTML = adminSubmissions.map(function (item) {
      var e = item.entry;
      var ref = getRowVideoRef(e);
      var watchUrl = ref ? (ref.provider === "youtube" ? e.youtube : "https://vimeo.com/" + ref.id) : "";
      var details = [e.director && "Dir. " + e.director, e.year, e.country, e.genres.join(", "), e.submitterEmail].filter(Boolean).join(" · ");
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(e.artist) + " — " + escapeHtml(e.song) + "</div>" +
            '<div class="admin-row-sub">' + escapeHtml(details) + "</div>" +
            '<div class="admin-row-sub' + (item.problems.length ? " is-problem" : "") + '">' +
              escapeHtml(item.problems.length ? item.problems.join(". ") : "Ready") + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            (watchUrl ? '<a class="admin-row-btn" href="' + escapeHtml(watchUrl) + '" target="_blank" rel="noopener noreferrer">Watch</a>' : "") +
            '<button type="button" class="admin-row-btn" data-submission-action="edit" data-id="' + escapeHtml(item.id) + '">Edit</button>' +
            '<button type="button" class="admin-row-btn" data-submission-action="approve" data-id="' + escapeHtml(item.id) + '">Approve</button>' +
            '<button type="button" class="admin-row-btn admin-row-btn-danger" data-submission-action="decline" data-id="' + escapeHtml(item.id) + '">Decline</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function setSubmissionsBusy(busy) {
    els.adminSubmissionsView.querySelectorAll("button").forEach(function (btn) { btn.disabled = busy; });
  }

  function approveSubmissions(items) {
    if (!items.length) return;
    // Two writes per submission, 500 per batch -- the rest stay queued.
    items = items.slice(0, 200);
    setSubmissionsBusy(true);
    setSubmissionsStatus("Adding " + items.length + "…");
    var added = [];
    reserveRowNums(items.length).then(function (rowNums) {
      return Promise.all(items.map(function (item, i) {
        var now = firebase.firestore.FieldValue.serverTimestamp();
        var doc = Object.assign({}, item.entry, {
          rowNum: rowNums[i], mvg: "", feature: false, spotlight: false, sponsored: false, backdoor: false,
          createdAt: now, updatedAt: now
        });
        var ref = getRowVideoRef(doc);
        if (!ref || ref.provider !== "vimeo") return doc;
        return fetchVimeoThumbnail(ref.id).then(function (thumb) { if (thumb) doc.vimeoThumb = thumb; return doc; });
      }));
    }).then(function (docs) {
      var batch = db.batch();
      docs.forEach(function (doc, i) {
        batch.set(db.collection("videos").doc(doc.rowNum), doc);
        batch.update(db.collection("submissions").doc(items[i].id), submissionResolution("approved", doc.rowNum));
      });
      return batch.commit().then(function () { added = docs; });
    }).then(function () {
      approvedThisSession = approvedThisSession.concat(added);
      setSubmissionsStatus("Added " + added.length + ". Publishing…");
      return publishSnapshot().then(function () {
        return "Added " + added.length + " and published to the live site.";
      }).catch(function (err) {
        console.error("Publish failed:", err);
        return "Added " + added.length + ", but publishing failed: " + err.message + " -- use the Publish button to retry.";
      });
    }).then(function (text) {
      setSubmissionsBusy(false);
      return loadSubmissions(text);
    }).catch(function (err) {
      console.error("Approving submissions failed:", err);
      setSubmissionsBusy(false);
      renderSubmissions();
      setSubmissionsStatus("Nothing was added: " + err.message, true);
    });
  }

  els.adminSubmissionsApproveAllBtn.addEventListener("click", function () {
    var ready = readySubmissions();
    if (ready.length && confirm("Add and publish " + ready.length + " submission" + (ready.length === 1 ? "" : "s") + "?")) approveSubmissions(ready);
  });

  els.adminSubmissionsList.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-submission-action]");
    if (!btn) return;
    var id = btn.getAttribute("data-id");
    var item = adminSubmissions.filter(function (s) { return s.id === id; })[0];
    if (!item) return;
    var action = btn.getAttribute("data-submission-action");
    if (action === "edit") {
      showAdminForm(Object.assign({ rowNum: "" }, item.entry));
      els.adminFormTitle.textContent = "Review Submission";
      els.adminFormDeleteBtn.hidden = true;
      state.adminSubmissionId = id;
    } else if (action === "approve") {
      if (!item.problems.length || confirm("This one was flagged: " + item.problems.join(". ") + ". Add it anyway?")) approveSubmissions([item]);
    } else if (confirm("Decline " + item.entry.artist + " — " + item.entry.song + "?")) {
      db.collection("submissions").doc(id).update(submissionResolution("declined")).then(function () {
        return loadSubmissions("Declined.");
      }).catch(function (err) {
        console.error("Declining submission failed:", err);
        setSubmissionsStatus("Couldn't decline that: " + err.message, true);
      });
    }
  });

  function goAdminSuggestions() {
    showAdminSuggestions();
    return loadEditSuggestions();
  }

  function loadEditSuggestions() {
    els.adminSuggestionsStatus.textContent = "Loading…";
    els.adminSuggestionsStatus.className = "admin-status";
    els.adminSuggestionsStatus.hidden = false;
    els.adminSuggestionsList.innerHTML = "";
    return db.collection("editSuggestions").where("status", "==", "pending").get().then(function (snap) {
      var docs = snap.docs.slice().sort(function (a, b) {
        var ta = a.data().createdAt, tb = b.data().createdAt;
        return (tb ? tb.toMillis() : 0) - (ta ? ta.toMillis() : 0);
      });
      renderEditSuggestions(docs);
      els.adminSuggestionsStatus.hidden = true;
      updateAdminBadge(els.adminSuggestionsBadge, docs.length);
    }).catch(function (err) {
      console.error("Loading edit suggestions failed:", err);
      els.adminSuggestionsStatus.textContent = "Couldn't load suggestions: " + err.message;
      els.adminSuggestionsStatus.className = "admin-status is-error";
    });
  }

  function renderEditSuggestions(docs) {
    if (!docs.length) {
      els.adminSuggestionsList.innerHTML = '<p class="admin-empty">No pending suggestions.</p>';
      return;
    }
    els.adminSuggestionsList.innerHTML = docs.map(function (doc) {
      var d = doc.data();
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(d.entryLabel || ("#" + d.rowNum)) + " — " + escapeHtml(d.fieldLabel || d.field) + "</div>" +
            '<div class="admin-row-sub">&ldquo;' + escapeHtml(d.currentValue || "(blank)") + '&rdquo; &rarr; &ldquo;' + escapeHtml(d.suggestedValue) + "&rdquo;" +
              (d.note ? " — " + escapeHtml(d.note) : "") + " — suggested by " + escapeHtml(d.submittedByName || "someone") + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-suggestion-action="accept" data-id="' + doc.id + '">Accept</button>' +
            '<button type="button" class="admin-row-btn admin-row-btn-danger" data-suggestion-action="decline" data-id="' + doc.id + '">Decline</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function applyEditSuggestion(data) {
    var patch = { updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
    if (data.field === "genres") {
      patch.genres = String(data.suggestedValue || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    } else {
      patch[data.field] = data.suggestedValue;
    }
    return db.collection("videos").doc(data.rowNum).update(patch);
  }

  els.adminSuggestionsList.addEventListener("click", function (e) {
    var id = null, accept = null;
    var acceptBtn = e.target.closest('[data-suggestion-action="accept"]');
    var declineBtn = e.target.closest('[data-suggestion-action="decline"]');
    if (acceptBtn) { id = acceptBtn.getAttribute("data-id"); accept = true; }
    else if (declineBtn) { id = declineBtn.getAttribute("data-id"); accept = false; }
    if (!id) return;

    var docRef = db.collection("editSuggestions").doc(id);
    els.adminSuggestionsStatus.hidden = true;
    var chain = accept
      ? docRef.get().then(function (doc) {
          if (!doc.exists) return;
          return applyEditSuggestion(doc.data()).then(function () { return docRef.update({ status: "accepted" }); });
        })
      : docRef.update({ status: "declined" });

    chain.then(function () {
      if (accept) {
        els.adminSuggestionsStatus.textContent = "Applied. Publishing…";
        els.adminSuggestionsStatus.className = "admin-status";
        els.adminSuggestionsStatus.hidden = false;
        return publishSnapshot().then(function (result) {
          els.adminSuggestionsStatus.textContent = "Applied and published " + result.count + " entries to the live site.";
        }).catch(function (err) {
          console.error("Publish failed:", err);
          els.adminSuggestionsStatus.textContent = "Applied, but publish failed: " + err.message + " -- use the Publish button to retry.";
          els.adminSuggestionsStatus.className = "admin-status is-error";
        });
      }
    }).then(function () {
      return loadEditSuggestions();
    }).catch(function (err) {
      console.error("Resolving edit suggestion failed:", err);
      els.adminSuggestionsStatus.textContent = "That didn't go through: " + err.message;
      els.adminSuggestionsStatus.className = "admin-status is-error";
      els.adminSuggestionsStatus.hidden = false;
    });
  });

  function loadVerificationRequests() {
    els.adminVerificationsStatus.textContent = "Loading…";
    els.adminVerificationsStatus.className = "admin-status";
    els.adminVerificationsStatus.hidden = false;
    els.adminVerificationsList.innerHTML = "";
    return db.collection("verificationRequests").where("status", "==", "pending").get().then(function (snap) {
      var docs = snap.docs.slice().sort(function (a, b) {
        var ta = a.data().createdAt, tb = b.data().createdAt;
        return (tb ? tb.toMillis() : 0) - (ta ? ta.toMillis() : 0);
      });
      renderVerificationRequests(docs);
      els.adminVerificationsStatus.hidden = true;
      updateAdminBadge(els.adminVerificationsBadge, docs.length);
    }).catch(function (err) {
      console.error("Loading verification requests failed:", err);
      els.adminVerificationsStatus.textContent = "Couldn't load requests: " + err.message;
      els.adminVerificationsStatus.className = "admin-status is-error";
    });
  }

  function goAdminVerifications() {
    showAdminVerifications();
    return loadVerificationRequests();
  }

  function renderVerificationRequests(docs) {
    if (!docs.length) {
      els.adminVerificationsList.innerHTML = '<p class="admin-empty">No pending verification requests.</p>';
      return;
    }
    els.adminVerificationsList.innerHTML = docs.map(function (doc) {
      var d = doc.data();
      var matchedLabels = (d.matchedRowNums || []).map(function (rn) {
        var row = findRowByNum(rn);
        return row ? (row.song || "(untitled)") + (row.artist ? " — " + row.artist : "") : "#" + rn;
      });
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(d.profileName || "Someone") + "</div>" +
            '<div class="admin-row-sub">Matched credits: ' + (matchedLabels.length ? escapeHtml(matchedLabels.join(", ")) : "(none listed)") + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-verification-action="approve" data-id="' + doc.id + '" data-uid="' + escapeHtml(d.profileUid) + '" data-name="' + escapeHtml(d.profileName || "") + '">Approve</button>' +
            '<button type="button" class="admin-row-btn admin-row-btn-danger" data-verification-action="decline" data-id="' + doc.id + '">Decline</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  els.adminVerificationsList.addEventListener("click", function (e) {
    var approveBtn = e.target.closest('[data-verification-action="approve"]');
    var declineBtn = e.target.closest('[data-verification-action="decline"]');
    if (!approveBtn && !declineBtn) return;

    var id = (approveBtn || declineBtn).getAttribute("data-id");
    var docRef = db.collection("verificationRequests").doc(id);
    els.adminVerificationsStatus.hidden = true;
    var chain = approveBtn
      ? db.collection("verifiedProfiles").doc(approveBtn.getAttribute("data-uid")).set({
          profileName: approveBtn.getAttribute("data-name") || "",
          approvedAt: firebase.firestore.FieldValue.serverTimestamp()
        }).then(function () { return docRef.update({ status: "approved" }); })
      : docRef.update({ status: "declined" });

    chain.then(function () {
      return loadVerificationRequests();
    }).catch(function (err) {
      console.error("Resolving verification request failed:", err);
      els.adminVerificationsStatus.textContent = "That didn't go through: " + err.message;
      els.adminVerificationsStatus.className = "admin-status is-error";
      els.adminVerificationsStatus.hidden = false;
    });
  });

  // ---- Blog Posts (admin editor) -----------------------------------------
  // Self-hosted replacement for the Squarespace-fed News feed -- see
  // news.html for the public listing/post pages this content actually
  // shows up on. A post's own document ID is pre-generated client-side
  // (db.collection().doc().id, no write) as soon as the editor opens for a
  // NEW post, so image uploads have a real postId to key off of (see
  // uploadBlogInlineImage()) even before the post itself is first saved.
  function slugify(text) {
    return String(text || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
  }

  // <input type="date"> works in plain YYYY-MM-DD strings, parsed/formatted
  // at local noon rather than midnight -- midnight is what makes date-only
  // values so prone to shifting a day backward once run through a
  // timezone behind UTC (a very common date-input bug).
  function toDateInputValue(date) {
    if (!date) return "";
    var yyyy = date.getFullYear();
    var mm = String(date.getMonth() + 1).padStart(2, "0");
    var dd = String(date.getDate()).padStart(2, "0");
    return yyyy + "-" + mm + "-" + dd;
  }

  function parseDateInputValue(str) {
    if (!str) return new Date();
    var parts = str.split("-").map(function (s) { return parseInt(s, 10); });
    return new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  }

  var blogPostsCache = [];
  var pendingBlogCoverBlob = null;
  var blogSlugManuallyEdited = false;

  function goAdminBlog() {
    showAdminBlogList();
    return loadBlogPostsAdmin();
  }

  function loadBlogPostsAdmin() {
    els.adminBlogListStatus.textContent = "Loading…";
    els.adminBlogListStatus.className = "admin-status";
    els.adminBlogListStatus.hidden = false;
    els.adminBlogList.innerHTML = "";
    return db.collection("blogPosts").get().then(function (snap) {
      blogPostsCache = snap.docs.map(function (doc) {
        var d = doc.data();
        d.id = doc.id;
        return d;
      }).sort(function (a, b) {
        var ta = a.updatedAt || a.createdAt, tb = b.updatedAt || b.createdAt;
        return (tb ? tb.toMillis() : 0) - (ta ? ta.toMillis() : 0);
      });
      renderAdminBlogList();
      els.adminBlogListStatus.hidden = true;
    }).catch(function (err) {
      console.error("Loading blog posts failed:", err);
      els.adminBlogListStatus.textContent = "Couldn't load posts: " + err.message;
      els.adminBlogListStatus.className = "admin-status is-error";
    });
  }

  function renderAdminBlogList() {
    if (!blogPostsCache.length) {
      els.adminBlogList.innerHTML = '<p class="admin-empty">No posts yet.</p>';
      return;
    }
    els.adminBlogList.innerHTML = blogPostsCache.map(function (p) {
      var badge = p.status === "published"
        ? '<span class="admin-badge">Published</span>'
        : '<span class="admin-badge admin-badge-backdoor">Draft</span>';
      return (
        '<div class="admin-row" data-postid="' + escapeHtml(p.id) + '">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(p.title || "(untitled)") + "</div>" +
            '<div class="admin-row-sub">/' + escapeHtml(p.slug || "") + " " + badge + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-blog-action="edit" data-id="' + escapeHtml(p.id) + '">Edit</button>' +
            '<button type="button" class="admin-row-btn admin-row-btn-danger" data-blog-action="delete" data-id="' + escapeHtml(p.id) + '">Delete</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function resetBlogCoverPreview() {
    pendingBlogCoverBlob = null;
    els.adminBlogCoverPreview.hidden = true;
    els.adminBlogCoverPreview.removeAttribute("src");
    els.adminBlogCoverInput.value = "";
  }

  // Its own full-viewport page (see .blog-editor-page in styles.css), not
  // another lightbox -- a 560px-capped modal squeezed the whole form into
  // an unusably cramped two-column grid. Sits stacked on top of the still-
  // open admin modal (z-index 1100 vs. the lightbox's 1000) rather than
  // replacing it, so closing it just reveals the blog list underneath
  // again with no extra state to restore.
  function openBlogEditorPage() {
    els.blogEditorPage.hidden = false;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeBlogEditorPage() {
    if (els.blogEditorPage.hidden) return;
    els.blogEditorPage.hidden = true;
    unlockBodyScroll();
  }

  function openBlogEditor(post) {
    blogSlugManuallyEdited = !!post;
    lastBlogBodyRange = null;
    els.adminBlogFormTitle.textContent = post ? "Edit Post" : "New Post";
    els.adminBlogPostId.value = post ? post.id : db.collection("blogPosts").doc().id;
    els.adminBlogTitleInput.value = post ? (post.title || "") : "";
    els.adminBlogSlugInput.value = post ? (post.slug || "") : "";
    els.adminBlogAuthorInput.value = post ? (post.authorName || "") : ((currentUser && (currentUser.displayName || currentUser.email)) || "");
    var existingDate = post && (post.publishedAt || post.createdAt);
    els.adminBlogDateInput.value = toDateInputValue(existingDate ? existingDate.toDate() : new Date());
    els.adminBlogExcerptInput.value = post ? (post.excerpt || "") : "";
    els.adminBlogBodyInput.innerHTML = post ? (post.body || "") : "";
    resetBlogCoverPreview();
    if (post && post.coverImageURL) {
      els.adminBlogCoverPreview.src = post.coverImageURL;
      els.adminBlogCoverPreview.hidden = false;
    }
    els.adminBlogFormStatus.hidden = true;
    els.adminBlogSaveDraftBtn.disabled = false;
    els.adminBlogPublishBtn.disabled = false;
    openBlogEditorPage();
  }

  els.adminGoBlogBtn.addEventListener("click", goAdminBlog);
  els.adminBlogBackBtn.addEventListener("click", showAdminLanding);
  els.adminBlogNewBtn.addEventListener("click", function () { openBlogEditor(null); });
  // A local close, not dismissTopModal() -- the editor page is stacked on
  // top of the still-open admin modal without its own history entry (see
  // openBlogEditorPage()), so routing through the history-back/closeAll
  // path would take the whole admin modal down with it instead of just
  // returning to the blog list underneath.
  els.adminBlogCancelBtn.addEventListener("click", closeBlogEditorPage);
  els.blogEditorCloseBtn.addEventListener("click", closeBlogEditorPage);

  els.adminBlogTitleInput.addEventListener("input", function () {
    if (!blogSlugManuallyEdited) els.adminBlogSlugInput.value = slugify(els.adminBlogTitleInput.value);
  });
  els.adminBlogSlugInput.addEventListener("input", function () { blogSlugManuallyEdited = true; });

  els.adminBlogList.addEventListener("click", function (e) {
    var editBtn = e.target.closest('[data-blog-action="edit"]');
    if (editBtn) {
      var post = blogPostsCache.filter(function (p) { return p.id === editBtn.getAttribute("data-id"); })[0];
      if (post) openBlogEditor(post);
      return;
    }
    var deleteBtn = e.target.closest('[data-blog-action="delete"]');
    if (deleteBtn) {
      var id = deleteBtn.getAttribute("data-id");
      var toDelete = blogPostsCache.filter(function (p) { return p.id === id; })[0];
      if (!window.confirm('Delete "' + (toDelete ? toDelete.title : "this post") + '"? This can\'t be undone.')) return;
      db.collection("blogPosts").doc(id).delete().then(function () {
        return loadBlogPostsAdmin();
      }).catch(function (err) {
        console.error("Deleting post failed:", err);
        els.adminBlogListStatus.textContent = "Delete failed: " + err.message;
        els.adminBlogListStatus.className = "admin-status is-error";
        els.adminBlogListStatus.hidden = false;
      });
    }
  });

  // ---- Channel Mode admin (DJ deck) ---------------------------------------
  // Edits `channel/current` directly (no separate draft/publish step --
  // every mutation auto-saves) so changes take effect live for anyone
  // already tuned in, DJ-deck style. See computeChannelPosition() /
  // tuneChannelMode() near the rest of TV Mode for the viewer side.
  var adminChannelDraft = null;
  // Re-renders the queue's "Plays at ..." / "Now playing" column periodically
  // while the panel is open -- those are wall-clock-derived, not something
  // Firestore pushes updates for on its own. Started in
  // finishLoadChannelAdmin(), stopped in showAdminLanding()/closeAdminModal()
  // (every path out of this view goes through one of those two).
  var adminChannelScheduleTimer = null;
  var ADMIN_CHANNEL_SCHEDULE_REFRESH_MS = 20000;

  function channelDocRef() {
    return db.collection("channel").doc("current");
  }

  function formatDuration(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var mm = h ? String(m).padStart(2, "0") : String(m);
    var ss = String(s).padStart(2, "0");
    return h ? (h + ":" + mm + ":" + ss) : (mm + ":" + ss);
  }

  // ---- Live view (side panel) ---------------------------------------------
  // A second, independent tuned-in player -- reuses the exact same
  // computeChannelPosition()/channelItemRef() scheduling functions the real
  // viewer side uses (so it's never a separate, potentially-inconsistent
  // guess at what's live), but keeps its own player/timer state rather than
  // touching state.tv/state.channel, since the admin panel isn't TV Mode
  // and shouldn't fight over the same player instance.
  var adminChannelPreviewPlayer = null;
  var adminChannelPreviewProvider = null;
  var adminChannelPreviewKind = null;
  var adminChannelPreviewIndex = -1;
  var adminChannelPreviewItem = null; // the exact item object reference currently loaded ("queue" kind only)
  var adminChannelPreviewInsertVideoId = null;
  var adminChannelPreviewTimer = null;
  var ADMIN_CHANNEL_PREVIEW_RESYNC_MS = 20000;

  function stopAdminChannelPreview() {
    if (adminChannelPreviewTimer) { clearInterval(adminChannelPreviewTimer); adminChannelPreviewTimer = null; }
    if (adminChannelPreviewPlayer && adminChannelPreviewPlayer.destroy) {
      try { adminChannelPreviewPlayer.destroy(); } catch (e) {}
    }
    adminChannelPreviewPlayer = null;
    adminChannelPreviewKind = null;
    adminChannelPreviewIndex = -1;
    adminChannelPreviewItem = null;
    adminChannelPreviewInsertVideoId = null;
    if (els.adminChannelPreviewBox) els.adminChannelPreviewBox.innerHTML = '<p class="admin-empty">Not tuned in.</p>';
    if (els.adminChannelPreviewLabel) els.adminChannelPreviewLabel.textContent = "";
  }

  // Drops every item that's already had its turn this cycle (i.e. sits
  // before the current position in PLAY order), so the queue drains over
  // time instead of looping forever, and whatever's live is always the
  // first item shown. Deliberately NOT tied to the admin's own Live View
  // reaching onEnded -- that only fires while the panel happens to be open
  // continuously, so a briefly-opened-then-closed panel would leave
  // already-aired items sitting there forever. Instead this runs on every
  // load and every periodic refresh, so it self-corrects whenever the
  // admin next looks, whether or not anyone was watching in between.
  //
  // Pruning shrinks `total`, which would otherwise shift where the
  // anchor-relative modulo loop lands for everyone -- resetting anchorAt to
  // "now minus however far into the current item we already are" keeps the
  // currently-playing item at the exact same playback position, just as
  // item 0 of a smaller loop, so nobody watching sees a jump.
  function pruneFinishedChannelItems() {
    if (!adminChannelDraft.items.length) return false;
    var pos = computeQueueLoopPosition(adminChannelDraft);
    if (!pos || pos.index === 0) return false;
    var toRemove = pos.order.slice(0, pos.index);
    toRemove.forEach(function (it) {
      var idx = adminChannelDraft.items.indexOf(it);
      if (idx !== -1) adminChannelDraft.items.splice(idx, 1);
    });
    adminChannelDraft.anchorAt = Date.now() - pos.offsetSec * 1000;
    return true;
  }

  function refreshAdminChannelQueueTick() {
    if (pruneFinishedChannelItems()) saveChannelDoc();
    renderAdminChannelQueue();
  }

  // Removes exactly the item that the Live View player just told us (via a
  // real onEnded event) finished playing, and restarts the clock from right
  // now for whatever's left -- deliberately NOT going through
  // pruneFinishedChannelItems()'s anchor-math re-derivation here, because
  // that can lag behind an actual onEnded by several seconds (buffering,
  // ads, or the resolved `duration` estimate being a touch off from the
  // real playback length), which made the previous version feel stuck
  // until the periodic tick eventually caught up. A real onEnded is ground
  // truth: this exact item is done, right now, full stop.
  function removeJustFinishedChannelItem(item) {
    var idx = adminChannelDraft.items.indexOf(item);
    if (idx === -1) return false;
    adminChannelDraft.items.splice(idx, 1);
    adminChannelDraft.anchorAt = Date.now();
    return true;
  }

  function loadAdminChannelPreviewTrack(pos) {
    var ref = channelItemRef(pos.item);
    if (!ref) return;
    adminChannelPreviewKind = pos.kind;
    adminChannelPreviewIndex = pos.kind === "queue" ? pos.index : -1;
    adminChannelPreviewItem = pos.kind === "queue" ? pos.item : null;
    adminChannelPreviewInsertVideoId = pos.kind === "insert" ? pos.item.videoId : null;
    els.adminChannelPreviewLabel.textContent = (pos.kind === "insert" ? "Interrupt: " : "Now playing: ") + channelItemTitle(pos.item);

    if (adminChannelPreviewPlayer && adminChannelPreviewPlayer.destroy) {
      try { adminChannelPreviewPlayer.destroy(); } catch (e) {}
    }
    adminChannelPreviewPlayer = null;
    els.adminChannelPreviewBox.innerHTML = '<div id="adminChannelPreviewTarget" style="width:100%;height:100%;"></div>';
    createVideoPlayer("adminChannelPreviewTarget", ref, {
      autoplay: true,
      controls: true,
      isStale: function () { return els.adminChannelView.hidden; },
      onEnded: function () {
        if (els.adminChannelView.hidden) return;
        if (adminChannelPreviewKind === "queue" && adminChannelPreviewItem &&
            removeJustFinishedChannelItem(adminChannelPreviewItem)) {
          saveChannelDoc();
          renderAdminChannelQueue();
        } else {
          // Not a queue item (e.g. a scheduledInsert just ended) -- fall
          // back to the anchor-derived catch-all.
          refreshAdminChannelQueueTick();
        }
        resyncAdminChannelPreview();
      },
      onError: function () { if (!els.adminChannelView.hidden) resyncAdminChannelPreview(); },
      onReady: function (player) {
        adminChannelPreviewPlayer = player;
        adminChannelPreviewProvider = ref.provider;
        // Starts muted -- this player autoplays the moment the admin opens
        // the panel, with no fresh click/gesture backing it, so audible
        // autoplay would likely get blocked by the browser anyway; native
        // controls (visible) let the admin unmute with one click.
        try {
          if (ref.provider === "youtube" && player.mute) player.mute();
          else if (ref.provider === "vimeo" && player.setMuted) player.setMuted(true);
        } catch (e) {}
        if (pos.offsetSec > 0.5) {
          if (ref.provider === "youtube") { try { player.seekTo(pos.offsetSec, true); } catch (e) {} }
          else if (ref.provider === "vimeo" && player.setCurrentTime) { player.setCurrentTime(pos.offsetSec).catch(function () {}); }
        }
      }
    });
  }

  function resyncAdminChannelPreview() {
    if (els.adminChannelView.hidden || !adminChannelDraft) return;
    var pos = computeChannelPosition(adminChannelDraft);
    if (!pos) {
      els.adminChannelPreviewLabel.textContent = "Nothing in the queue yet.";
      els.adminChannelPreviewBox.innerHTML = '<p class="admin-empty">Not tuned in.</p>';
      return;
    }
    var sameTrack = pos.kind === "insert"
      ? (adminChannelPreviewKind === "insert" && adminChannelPreviewInsertVideoId === pos.item.videoId)
      : (adminChannelPreviewKind === "queue" && adminChannelPreviewIndex === pos.index);
    if (!sameTrack) { loadAdminChannelPreviewTrack(pos); return; }
    if (!adminChannelPreviewPlayer || !adminChannelPreviewPlayer.getCurrentTime) return;
    if (adminChannelPreviewProvider === "vimeo") {
      adminChannelPreviewPlayer.getCurrentTime().then(function (current) {
        if (typeof current === "number" && Math.abs(current - pos.offsetSec) > CHANNEL_DRIFT_TOLERANCE_SEC && adminChannelPreviewPlayer.setCurrentTime) {
          adminChannelPreviewPlayer.setCurrentTime(pos.offsetSec).catch(function () {});
        }
      }).catch(function () {});
      return;
    }
    try {
      var current = adminChannelPreviewPlayer.getCurrentTime();
      if (typeof current === "number" && Math.abs(current - pos.offsetSec) > CHANNEL_DRIFT_TOLERANCE_SEC) {
        adminChannelPreviewPlayer.seekTo(pos.offsetSec, true);
      }
    } catch (e) {}
  }

  function startAdminChannelPreview() {
    stopAdminChannelPreview();
    resyncAdminChannelPreview();
    adminChannelPreviewTimer = setInterval(resyncAdminChannelPreview, ADMIN_CHANNEL_PREVIEW_RESYNC_MS);
  }

  function goAdminChannel() {
    showAdminChannelView();
    return loadChannelAdmin();
  }

  function finishLoadChannelAdmin() {
    els.adminChannelModeOrdered.checked = adminChannelDraft.mode !== "shuffled";
    els.adminChannelModeShuffled.checked = adminChannelDraft.mode === "shuffled";
    els.adminChannelReshuffleBtn.hidden = adminChannelDraft.mode !== "shuffled";
    populateAdminChannelPlaylistSelect();
    refreshAdminChannelQueueTick();
    els.adminChannelStatus.hidden = true;
    resolveMissingChannelDurations();
    if (adminChannelScheduleTimer) clearInterval(adminChannelScheduleTimer);
    adminChannelScheduleTimer = setInterval(refreshAdminChannelQueueTick, ADMIN_CHANNEL_SCHEDULE_REFRESH_MS);
    startAdminChannelPreview();
  }

  function loadChannelAdmin() {
    els.adminChannelStatus.textContent = "Loading…";
    els.adminChannelStatus.className = "admin-status";
    els.adminChannelStatus.hidden = false;
    return channelDocRef().get().then(function (doc) {
      if (doc.exists) {
        adminChannelDraft = doc.data();
        if (!adminChannelDraft.items) adminChannelDraft.items = [];
        if (!adminChannelDraft.mode) adminChannelDraft.mode = "ordered";
        finishLoadChannelAdmin();
        return;
      }
      // First-ever use -- create the doc with a fresh anchor, then read it
      // back so the local copy holds a real resolved Timestamp rather than
      // an unresolved serverTimestamp() sentinel, which would otherwise
      // silently reset the anchor to "now" again on the next unrelated
      // save (add a video, reorder, etc).
      var fresh = {
        items: [], mode: "ordered", shuffleSeed: 0,
        anchorAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      return channelDocRef().set(fresh).then(function () { return channelDocRef().get(); }).then(function (doc2) {
        adminChannelDraft = doc2.data();
        finishLoadChannelAdmin();
      });
    }).catch(function (err) {
      console.error("Loading channel failed:", err);
      els.adminChannelStatus.textContent = "Couldn't load the Channel: " + err.message;
      els.adminChannelStatus.className = "admin-status is-error";
    });
  }

  function saveChannelDoc() {
    adminChannelDraft.updatedAt = firebase.firestore.FieldValue.serverTimestamp();
    return channelDocRef().set(adminChannelDraft).catch(function (err) {
      console.error("Saving channel failed:", err);
      els.adminChannelStatus.textContent = "Save failed: " + err.message;
      els.adminChannelStatus.className = "admin-status is-error";
      els.adminChannelStatus.hidden = false;
    });
  }

  function populateAdminChannelPlaylistSelect() {
    var playlists = loadPlaylists();
    if (!playlists.length) {
      els.adminChannelPlaylistSelect.innerHTML = '<option value="">No playlists yet</option>';
      els.adminChannelPlaylistSelect.disabled = true;
      return;
    }
    els.adminChannelPlaylistSelect.disabled = false;
    els.adminChannelPlaylistSelect.innerHTML = playlists.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) + " (" + p.rowNums.length + ")</option>";
    }).join("");
  }

  // Includes the date, not just the time -- a long queue (hundreds of
  // videos) can easily push "plays at" times a day or more out, where a
  // bare time-of-day would be ambiguous about which day it means.
  function formatScheduleClock(date) {
    return date.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " +
      date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  // "When does each item actually play" -- reuses the exact same
  // channelPlayOrder()/computeChannelPosition() the viewer side uses (so
  // this is never out of sync with reality), then walks forward one full
  // loop from right now: the currently-playing item starts `offsetSec`
  // seconds ago, everything after it stacks up by real duration. Keyed by
  // item object reference (not rowNum) since seededShuffle() preserves the
  // original item objects, and rowNum alone wouldn't disambiguate a video
  // added to the queue more than once.
  function computeAdminChannelSchedule() {
    var map = new Map();
    var order = channelPlayOrder(adminChannelDraft);
    if (!order.length || !adminChannelDraft.anchorAt) return map;
    // Deliberately the queue-only position (ignores any active
    // scheduledInsert) -- the regular rotation's "plays at" schedule keeps
    // ticking through an interrupt rather than pausing for it, see
    // activeScheduledInsert()'s comment.
    var pos = computeQueueLoopPosition(adminChannelDraft);
    if (!pos) return map;
    var t = Date.now() - pos.offsetSec * 1000;
    for (var i = 0; i < order.length; i++) {
      var item = order[(pos.index + i) % order.length];
      map.set(item, { startsAt: new Date(t), isNowPlaying: i === 0 });
      t += item.duration * 1000;
    }
    return map;
  }

  function renderAdminChannelQueue() {
    var items = adminChannelDraft.items;
    els.adminChannelQueueCount.textContent = String(items.length);
    var total = items.reduce(function (s, it) { return s + (it.duration || 0); }, 0);
    els.adminChannelQueueDuration.textContent = formatDuration(total);
    renderAdminChannelScheduledInsert();
    if (!items.length) {
      els.adminChannelQueueList.innerHTML = '<p class="admin-empty">Queue is empty -- search for a video or add a playlist below.</p>';
      return;
    }
    var schedule = computeAdminChannelSchedule();
    els.adminChannelQueueList.innerHTML = items.map(function (it, i) {
      var title = escapeHtml(channelItemTitle(it)) + (it.provider ? " (inserted link)" : "");
      var dur = it.duration ? formatDuration(it.duration) : "resolving duration…";
      var sched = schedule.get(it);
      var schedText = sched
        ? (sched.isNowPlaying ? "&#9654; Now playing" : "Plays at " + formatScheduleClock(sched.startsAt))
        : (it.duration ? "Not scheduled (skipped)" : "");
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + (i + 1) + ". " + title + "</div>" +
            '<div class="admin-row-sub">' + dur + (schedText ? " · " + schedText : "") + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-channel-action="up" data-index="' + i + '"' + (i === 0 ? " disabled" : "") + ">&uarr;</button>" +
            '<button type="button" class="admin-row-btn" data-channel-action="down" data-index="' + i + '"' + (i === items.length - 1 ? " disabled" : "") + ">&darr;</button>" +
            '<button type="button" class="admin-row-btn admin-row-btn-danger" data-channel-action="remove" data-index="' + i + '">Remove</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function renderAdminChannelVideoResults() {
    var query = els.adminChannelVideoSearch.value.trim().toLowerCase();
    if (!query) { els.adminChannelVideoResults.innerHTML = ""; return; }
    var rows = state.rows.filter(function (r) {
      return hasVideo(r) && (r.artist + " " + r.song + " " + (r.director || "")).toLowerCase().indexOf(query) !== -1;
    }).slice(0, 25);
    if (!rows.length) { els.adminChannelVideoResults.innerHTML = '<p class="admin-empty">No matches.</p>'; return; }
    els.adminChannelVideoResults.innerHTML = rows.map(function (r) {
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(r.artist) + " — " + escapeHtml(r.song) + "</div>" +
            '<div class="admin-row-sub">#' + escapeHtml(r.rowNum) + (r.director ? " · " + escapeHtml(r.director) : "") + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-channel-action="add-video" data-rownum="' + escapeHtml(r.rowNum) + '">Add to end</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function addRowToChannelQueue(rowNum) {
    var row = findRowByNum(rowNum);
    if (!row || !hasVideo(row)) return;
    adminChannelDraft.items.push({ rowNum: String(rowNum), duration: 0, addedAt: Date.now() });
    renderAdminChannelQueue();
    saveChannelDoc();
    resolveMissingChannelDurations();
  }

  function addPlaylistToChannelQueue(playlistId) {
    var playlist = findPlaylist(playlistId);
    if (!playlist) return;
    var added = 0;
    playlist.rowNums.forEach(function (rn) {
      var row = findRowByNum(rn);
      if (row && hasVideo(row)) {
        adminChannelDraft.items.push({ rowNum: String(rn), duration: 0, addedAt: Date.now() });
        added++;
      }
    });
    if (!added) return;
    renderAdminChannelQueue();
    saveChannelDoc();
    resolveMissingChannelDurations();
  }

  function moveChannelItem(index, dir) {
    var items = adminChannelDraft.items;
    var target = index + dir;
    if (target < 0 || target >= items.length) return;
    var tmp = items[index]; items[index] = items[target]; items[target] = tmp;
    renderAdminChannelQueue();
    saveChannelDoc();
  }

  function removeChannelItem(index) {
    adminChannelDraft.items.splice(index, 1);
    renderAdminChannelQueue();
    saveChannelDoc();
  }

  // No duration data exists anywhere in the catalog today, so it's fetched
  // once per video the first time it's added to the Channel queue and
  // cached on the queue item itself (not written back to the `videos` doc
  // -- keeps this self-contained rather than touching the main catalog
  // schema for a Channel-only need). Vimeo's oEmbed conveniently returns
  // duration directly; YouTube's doesn't, so that branch briefly loads a
  // real (hidden, silent, no-autoplay) player just long enough to read
  // getDuration() off it, then tears it down.
  var channelDurationProbeSeq = 0;

  function resolveDurationForRef(ref) {
    if (!ref) return Promise.resolve(0);
    if (ref.provider === "vimeo") {
      return fetch("https://vimeo.com/api/oembed.json?url=" + encodeURIComponent("https://vimeo.com/" + ref.id))
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (data) { return (data && data.duration) || 0; })
        .catch(function () { return 0; });
    }
    return new Promise(function (resolve) {
      // Unique per call -- resolveMissingChannelDurations() now runs several
      // of these concurrently (bulk Shuffle Add), so a shared fixed id would
      // have each probe's setup/teardown stomp on the others'.
      var hiddenId = "channelDurationProbe" + (channelDurationProbeSeq++);
      var div = document.createElement("div");
      div.id = hiddenId;
      div.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:-9999px;";
      document.body.appendChild(div);
      var settled = false;
      var probePlayer = null;
      function finish(sec) {
        if (settled) return;
        settled = true;
        try { if (probePlayer && probePlayer.destroy) probePlayer.destroy(); } catch (e) {}
        div.remove();
        resolve(sec || 0);
      }
      createVideoPlayer(hiddenId, ref, {
        autoplay: false,
        controls: false,
        isStale: function () { return settled; },
        onError: function () { finish(0); },
        onReady: function (player) {
          probePlayer = player;
          var attempts = 0;
          (function poll() {
            var d = 0;
            try { d = player.getDuration(); } catch (e) {}
            if (d > 0 || attempts >= 8) { finish(d); return; }
            attempts++;
            setTimeout(poll, 250);
          })();
        }
      });
      setTimeout(function () { finish(0); }, 6000); // hard cap so a stuck probe can't hang the admin UI
    });
  }

  // Resolves several videos' durations at once (a worker pool, not one
  // Promise.all -- unbounded concurrency here would mean up to a Shuffle
  // Add +1000 worth of hidden YouTube iframes loading simultaneously,
  // which would bog down or crash the tab) and reports progress, since
  // Shuffle Add can mean waiting on hundreds of these. Saves are debounced
  // to one write ~1s after the last resolution lands rather than one
  // Firestore write per video.
  var CHANNEL_DURATION_CONCURRENCY = 5;
  var channelDurationSaveDebounce = null;

  function resolveMissingChannelDurations() {
    var missing = adminChannelDraft.items.filter(function (it) { return !it.duration; });
    if (!missing.length) return;
    var total = missing.length;
    var done = 0;
    var nextIndex = 0;

    function scheduleSave() {
      if (channelDurationSaveDebounce) clearTimeout(channelDurationSaveDebounce);
      channelDurationSaveDebounce = setTimeout(function () { saveChannelDoc(); }, 1000);
    }

    function reportProgress() {
      els.adminChannelStatus.className = "admin-status";
      els.adminChannelStatus.textContent = "Resolving durations: " + done + " / " + total + "…";
      els.adminChannelStatus.hidden = false;
    }

    function worker() {
      if (nextIndex >= missing.length) return Promise.resolve();
      var item = missing[nextIndex++];
      var ref = channelItemRef(item);
      var work = ref ? resolveDurationForRef(ref) : Promise.resolve(0);
      return work.then(function (sec) {
        item.duration = sec;
        done++;
        reportProgress();
        renderAdminChannelQueue();
        scheduleSave();
        return worker();
      });
    }

    reportProgress();
    var pool = [];
    for (var i = 0; i < CHANNEL_DURATION_CONCURRENCY; i++) pool.push(worker());
    Promise.all(pool).then(function () {
      els.adminChannelStatus.hidden = true;
      if (channelDurationSaveDebounce) { clearTimeout(channelDurationSaveDebounce); channelDurationSaveDebounce = null; }
      saveChannelDoc();
    });
  }

  // Bulk-populates the queue with `count` random, not-already-queued
  // catalog videos -- a quick way to seed a long-running Channel without
  // hand-picking hundreds of tracks. Falls back to however many eligible
  // videos actually exist if the catalog (minus what's already queued)
  // has fewer than `count` left.
  function shuffleAddToChannelQueue(count) {
    var queued = {};
    adminChannelDraft.items.forEach(function (it) { queued[it.rowNum] = true; });
    var eligible = state.rows.filter(function (r) { return hasVideo(r) && !queued[r.rowNum]; });
    var picked = shuffle(eligible).slice(0, count);
    if (!picked.length) return;
    picked.forEach(function (row) {
      adminChannelDraft.items.push({ rowNum: String(row.rowNum), duration: 0, addedAt: Date.now() });
    });
    renderAdminChannelQueue();
    saveChannelDoc();
    resolveMissingChannelDurations();
  }

  // ---- Insert a YouTube/Vimeo link (not necessarily in the catalog) ------
  function parseChannelVideoUrl(url) {
    var yt = extractYouTubeId(url);
    if (yt) return { provider: "youtube", id: yt };
    var vm = extractVimeoId(url);
    if (vm) return { provider: "vimeo", id: vm };
    return null;
  }

  function fetchOEmbedTitle(ref) {
    var url = ref.provider === "youtube"
      ? "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + ref.id)
      : "https://vimeo.com/api/oembed.json?url=" + encodeURIComponent("https://vimeo.com/" + ref.id);
    return fetch(url)
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data) return null;
        return (data.author_name ? data.author_name + " — " : "") + (data.title || "");
      })
      .catch(function () { return null; });
  }

  function renderAdminChannelScheduledInsert() {
    var si = adminChannelDraft.scheduledInsert;
    if (!si) { els.adminChannelScheduledInsertRow.hidden = true; return; }
    var playAtMs = si.playAt && si.playAt.toMillis ? si.playAt.toMillis() : si.playAt;
    var now = Date.now();
    var text;
    if (now < playAtMs) text = 'Scheduled: "' + si.title + '" plays at ' + formatScheduleClock(new Date(playAtMs));
    else if (now < playAtMs + si.duration * 1000) text = '🔴 Playing now: "' + si.title + '"';
    else text = '"' + si.title + '" already aired -- clear this or it\'ll keep showing as pending';
    els.adminChannelScheduledInsertText.textContent = text;
    els.adminChannelScheduledInsertRow.hidden = false;
  }

  function insertChannelVideo() {
    var url = els.adminChannelInsertUrl.value.trim();
    var ref = parseChannelVideoUrl(url);
    if (!ref) {
      els.adminChannelInsertStatus.className = "admin-status is-error";
      els.adminChannelInsertStatus.textContent = "Couldn't recognize that as a YouTube or Vimeo link.";
      els.adminChannelInsertStatus.hidden = false;
      return;
    }
    var timing = document.querySelector('input[name="adminChannelInsertTiming"]:checked').value;
    var playAtMs = null;
    if (timing === "now") {
      playAtMs = Date.now();
    } else if (timing === "at") {
      playAtMs = new Date(els.adminChannelInsertTime.value).getTime();
      if (!els.adminChannelInsertTime.value || isNaN(playAtMs)) {
        els.adminChannelInsertStatus.className = "admin-status is-error";
        els.adminChannelInsertStatus.textContent = "Pick a valid date/time first.";
        els.adminChannelInsertStatus.hidden = false;
        return;
      }
    }

    els.adminChannelInsertBtn.disabled = true;
    els.adminChannelInsertStatus.className = "admin-status";
    els.adminChannelInsertStatus.textContent = "Looking up video…";
    els.adminChannelInsertStatus.hidden = false;

    Promise.all([fetchOEmbedTitle(ref), resolveDurationForRef(ref)]).then(function (results) {
      els.adminChannelInsertBtn.disabled = false;
      var title = results[0] || (ref.provider === "youtube" ? "YouTube video " : "Vimeo video ") + ref.id;
      var duration = results[1];
      if (!duration) {
        els.adminChannelInsertStatus.className = "admin-status is-error";
        els.adminChannelInsertStatus.textContent = "Couldn't determine that video's length -- double check the link and try again.";
        return;
      }
      if (timing === "end") {
        adminChannelDraft.items.push({ provider: ref.provider, videoId: ref.id, title: title, duration: duration, addedAt: Date.now() });
        renderAdminChannelQueue();
      } else {
        // Only one scheduled insert at a time -- setting a new one replaces
        // whatever was pending, same as swapping a cart on a DJ deck.
        adminChannelDraft.scheduledInsert = { provider: ref.provider, videoId: ref.id, title: title, duration: duration, playAt: playAtMs };
        renderAdminChannelScheduledInsert();
      }
      saveChannelDoc();
      els.adminChannelInsertUrl.value = "";
      els.adminChannelInsertStatus.hidden = true;
    });
  }

  els.adminChannelInsertBtn.addEventListener("click", insertChannelVideo);

  Array.prototype.forEach.call(document.querySelectorAll('input[name="adminChannelInsertTiming"]'), function (radio) {
    radio.addEventListener("change", function () {
      els.adminChannelInsertTime.disabled = this.value !== "at";
    });
  });

  els.adminChannelCancelInsertBtn.addEventListener("click", function () {
    adminChannelDraft.scheduledInsert = null;
    saveChannelDoc();
    renderAdminChannelScheduledInsert();
  });

  els.adminGoChannelBtn.addEventListener("click", goAdminChannel);
  els.adminChannelBackBtn.addEventListener("click", showAdminLanding);

  els.adminChannelVideoSearch.addEventListener("input", renderAdminChannelVideoResults);

  els.adminChannelVideoResults.addEventListener("click", function (e) {
    var btn = e.target.closest('[data-channel-action="add-video"]');
    if (!btn) return;
    addRowToChannelQueue(btn.getAttribute("data-rownum"));
  });

  els.adminChannelAddPlaylistBtn.addEventListener("click", function () {
    addPlaylistToChannelQueue(els.adminChannelPlaylistSelect.value);
  });

  els.adminChannelShuffleRow.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-shuffle-count]");
    if (!btn) return;
    shuffleAddToChannelQueue(parseInt(btn.getAttribute("data-shuffle-count"), 10));
  });

  els.adminChannelQueueList.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-channel-action]");
    if (!btn) return;
    var index = parseInt(btn.getAttribute("data-index"), 10);
    var action = btn.getAttribute("data-channel-action");
    if (action === "up") moveChannelItem(index, -1);
    else if (action === "down") moveChannelItem(index, 1);
    else if (action === "remove") removeChannelItem(index);
  });

  els.adminChannelModeOrdered.addEventListener("change", function () {
    if (!els.adminChannelModeOrdered.checked) return;
    adminChannelDraft.mode = "ordered";
    els.adminChannelReshuffleBtn.hidden = true;
    saveChannelDoc();
  });
  els.adminChannelModeShuffled.addEventListener("change", function () {
    if (!els.adminChannelModeShuffled.checked) return;
    adminChannelDraft.mode = "shuffled";
    if (!adminChannelDraft.shuffleSeed) adminChannelDraft.shuffleSeed = Math.floor(Math.random() * 1e9);
    els.adminChannelReshuffleBtn.hidden = false;
    saveChannelDoc();
  });
  els.adminChannelReshuffleBtn.addEventListener("click", function () {
    adminChannelDraft.shuffleSeed = Math.floor(Math.random() * 1e9);
    saveChannelDoc();
  });
  els.adminChannelRestartBtn.addEventListener("click", function () {
    if (!window.confirm("Restart the Channel from the top of the queue for everyone currently watching?")) return;
    adminChannelDraft.anchorAt = firebase.firestore.FieldValue.serverTimestamp();
    saveChannelDoc().then(function () { return channelDocRef().get(); }).then(function (doc) {
      adminChannelDraft.anchorAt = doc.data().anchorAt;
    });
  });

  // ---- WYSIWYG toolbar ---------------------------------------------------
  // document.execCommand is deprecated but still broadly functional for
  // this exact use case (basic rich text) across evergreen browsers -- the
  // pragmatic choice for a no-build-step vanilla-JS admin tool over pulling
  // in a whole editor library for four formatting commands.
  els.adminBlogToolbar.addEventListener("click", function (e) {
    var btn = e.target.closest("button[data-cmd]");
    if (!btn) return;
    els.adminBlogBodyInput.focus();
    document.execCommand(btn.getAttribute("data-cmd"), false, btn.getAttribute("data-arg") || null);
  });

  function uploadBlogInlineImage(file) {
    var postId = els.adminBlogPostId.value;
    return resizeImageFile(file, 1600).then(function (blob) {
      var path = "blog-images/" + postId + "/" + Date.now() + ".jpg";
      return firebase.storage().ref(path).put(blob, { contentType: "image/jpeg" });
    }).then(function (snap) { return snap.ref.getDownloadURL(); });
  }

  // Clicking ANYTHING outside the contenteditable body (a toolbar button,
  // the file input) collapses/moves the DOM selection before a click
  // handler's own code gets a chance to read it -- capturing "where was
  // the cursor" only at the moment of the click is already too late.
  // Tracking it continuously via selectionchange instead means the image
  // insert always has an accurate last-known caret position to restore,
  // regardless of what stole focus in between. Falls back to inserting at
  // the end of the body if nothing's been placed in it yet (e.g. the very
  // first click is straight on the Image button before ever focusing body).
  var lastBlogBodyRange = null;
  document.addEventListener("selectionchange", function () {
    if (els.blogEditorPage.hidden) return;
    var sel = window.getSelection();
    if (!sel.rangeCount) return;
    var range = sel.getRangeAt(0);
    if (els.adminBlogBodyInput.contains(range.commonAncestorContainer)) {
      lastBlogBodyRange = range.cloneRange();
    }
  });

  function restoreBlogBodySelection() {
    els.adminBlogBodyInput.focus();
    var sel = window.getSelection();
    sel.removeAllRanges();
    if (lastBlogBodyRange) {
      sel.addRange(lastBlogBodyRange);
    } else {
      var range = document.createRange();
      range.selectNodeContents(els.adminBlogBodyInput);
      range.collapse(false);
      sel.addRange(range);
    }
  }

  // execCommand("createLink") silently no-ops when the selection is a
  // single image (returns true, changes nothing -- confirmed empirically,
  // not just a hunch) instead of throwing or doing something visibly wrong,
  // which makes it an easy thing to ship broken without noticing. Detected
  // the same way a browser represents "you clicked an image inside a
  // contenteditable": a collapsed-length-1 range whose one selected child
  // is that img. Wrapping/unwrapping it in <a> by hand sidesteps
  // execCommand for that case entirely; plain text selections still go
  // through execCommand as before, since that half already works fine.
  function getSelectedImageNode() {
    var sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    if (range.startContainer !== range.endContainer) return null;
    if (range.endOffset - range.startOffset !== 1) return null;
    var node = range.startContainer.childNodes[range.startOffset];
    return (node && node.nodeType === 1 && node.tagName === "IMG") ? node : null;
  }

  function wrapImageInLink(img, url) {
    var existingAnchor = img.closest("a");
    if (existingAnchor) {
      existingAnchor.setAttribute("href", url);
      return;
    }
    var a = document.createElement("a");
    a.href = url;
    img.parentNode.insertBefore(a, img);
    a.appendChild(img);
  }

  function unwrapImageLink(img) {
    var existingAnchor = img.closest("a");
    if (!existingAnchor || !existingAnchor.parentNode) return;
    existingAnchor.parentNode.insertBefore(img, existingAnchor);
    existingAnchor.parentNode.removeChild(existingAnchor);
  }

  els.adminBlogLinkBtn.addEventListener("click", function () {
    restoreBlogBodySelection();
    var img = getSelectedImageNode();
    var url = window.prompt("Link URL:", "https://");
    if (!url) return;
    if (img) wrapImageInLink(img, url); else document.execCommand("createLink", false, url);
  });

  els.adminBlogUnlinkBtn.addEventListener("click", function () {
    restoreBlogBodySelection();
    var img = getSelectedImageNode();
    if (img) { unwrapImageLink(img); return; }
    document.execCommand("unlink", false, null);
  });

  els.adminBlogImageBtn.addEventListener("click", function () {
    els.adminBlogInlineImageInput.click();
  });

  // "+ Video" searches the catalog instead of taking a raw YouTube/Vimeo
  // URL -- a picked video's cover art gets inserted as a card linking to
  // that video's own lightbox hash (lightboxHash(), the same deep link the
  // "Copy link" share button produces), rather than embedding a bare
  // iframe. Clicking the card on the public post opens the site's real
  // lightbox on top of the page instead of navigating away (see the click
  // handler added in news.html); an admin without JS, or opening the link
  // in a new tab, still lands on a working lightbox via the deep link.
  els.adminBlogVideoBtn.addEventListener("click", function () {
    els.adminBlogVideoSearch.value = "";
    els.adminBlogVideoResults.innerHTML = "";
    els.blogVideoPickerModal.hidden = false;
    els.adminBlogVideoSearch.focus();
  });

  function closeBlogVideoPickerModal() {
    if (els.blogVideoPickerModal.hidden) return;
    els.blogVideoPickerModal.hidden = true;
  }

  els.blogVideoPickerClose.addEventListener("click", closeBlogVideoPickerModal);
  els.blogVideoPickerModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) closeBlogVideoPickerModal();
  });

  function renderBlogVideoPickerResults() {
    var query = els.adminBlogVideoSearch.value.trim().toLowerCase();
    if (!query) { els.adminBlogVideoResults.innerHTML = ""; return; }
    var rows = state.rows.filter(function (r) {
      return hasVideo(r) && (r.artist + " " + r.song + " " + (r.director || "")).toLowerCase().indexOf(query) !== -1;
    }).slice(0, 25);
    if (!rows.length) { els.adminBlogVideoResults.innerHTML = '<p class="admin-empty">No matches.</p>'; return; }
    els.adminBlogVideoResults.innerHTML = rows.map(function (r) {
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(r.artist) + " — " + escapeHtml(r.song) + "</div>" +
            '<div class="admin-row-sub">#' + escapeHtml(r.rowNum) + (r.director ? " · " + escapeHtml(r.director) : "") + "</div>" +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-blog-video-insert="' + escapeHtml(r.rowNum) + '">Insert</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  els.adminBlogVideoSearch.addEventListener("input", renderBlogVideoPickerResults);

  // YouTube's thumbnail URL is predictable by ID; Vimeo's isn't, so it
  // reuses whatever vimeoThumb was already cached at import time, falling
  // back to a fresh oEmbed call (same fallback fetchVimeoThumbnail() covers
  // for the admin cover-art download feature).
  function blogVideoCardThumbUrl(row) {
    var ref = getRowVideoRef(row);
    if (!ref) return Promise.resolve(null);
    if (ref.provider === "youtube") return Promise.resolve("https://i.ytimg.com/vi/" + ref.id + "/hqdefault.jpg");
    return row.vimeoThumb ? Promise.resolve(row.vimeoThumb) : fetchVimeoThumbnail(ref.id);
  }

  // The card's provider/videoid/title/artist/director are baked into its
  // own data attributes at insert time -- news.html's lightbox reads them
  // straight off the clicked element, no fetch needed. The alternative
  // (looking the row up live) doesn't work for a signed-out blog reader:
  // the `videos` collection is admin-read-only (firestore.rules), and the
  // public site's own full-catalog snapshot is a ~24MB JSON, both wrong
  // for "open one video's lightbox from a blog post."
  function insertBlogVideoCard(row) {
    var insertBtn = els.adminBlogVideoResults.querySelector('[data-blog-video-insert="' + row.rowNum + '"]');
    if (insertBtn) { insertBtn.disabled = true; insertBtn.textContent = "…"; }
    var videoRef = getRowVideoRef(row);
    blogVideoCardThumbUrl(row).then(function (thumbUrl) {
      var label = (row.artist ? row.artist + " — " : "") + (row.song || "Untitled");
      var href = location.origin + "/" + lightboxHash(row);
      var imgHtml = thumbUrl ? '<img src="' + escapeHtml(thumbUrl) + '" alt="" loading="lazy">' : "";
      restoreBlogBodySelection();
      document.execCommand("insertHTML", false,
        '<div class="blog-video-card" contenteditable="false">' +
          '<a href="' + escapeHtml(href) + '" class="blog-video-card-link"' +
            ' data-provider="' + escapeHtml(videoRef ? videoRef.provider : "") + '"' +
            ' data-videoid="' + escapeHtml(videoRef ? videoRef.id : "") + '"' +
            ' data-title="' + escapeHtml(row.song || "Untitled") + '"' +
            ' data-artist="' + escapeHtml(row.artist || "") + '"' +
            ' data-director="' + escapeHtml(row.director || "") + '"' +
            ' target="_blank" rel="noopener">' +
            imgHtml +
            '<span class="blog-video-card-play">&#9658;</span>' +
            '<span class="blog-video-card-caption">' + escapeHtml(label) + "</span>" +
          "</a>" +
        "</div>");
      closeBlogVideoPickerModal();
    });
  }

  els.adminBlogVideoResults.addEventListener("click", function (e) {
    var insertBtn = e.target.closest("[data-blog-video-insert]");
    if (!insertBtn) return;
    var row = findRowByNum(insertBtn.getAttribute("data-blog-video-insert"));
    if (row) insertBlogVideoCard(row);
  });

  els.adminBlogInlineImageInput.addEventListener("change", function () {
    var file = els.adminBlogInlineImageInput.files[0];
    els.adminBlogInlineImageInput.value = "";
    if (!file) return;
    els.adminBlogImageBtn.disabled = true;
    uploadBlogInlineImage(file).then(function (url) {
      restoreBlogBodySelection();
      document.execCommand("insertHTML", false, '<img src="' + url + '" alt="">');
    }).catch(function (err) {
      console.error("Inline image upload failed:", err);
      alert("Couldn't upload that image -- please try again.");
    }).finally(function () {
      els.adminBlogImageBtn.disabled = false;
    });
  });

  els.adminBlogCoverInput.addEventListener("change", function () {
    var file = els.adminBlogCoverInput.files[0];
    if (!file) return;
    resizeImageFile(file, 1600).then(function (blob) {
      pendingBlogCoverBlob = blob;
      els.adminBlogCoverPreview.src = URL.createObjectURL(blob);
      els.adminBlogCoverPreview.hidden = false;
    }).catch(function (err) {
      console.error("Cover image resize failed:", err);
      els.adminBlogFormStatus.textContent = "Couldn't read that image -- try a different file.";
      els.adminBlogFormStatus.className = "admin-status is-error";
      els.adminBlogFormStatus.hidden = false;
    });
  });

  // Plain text preview of the body, used only as the excerpt fallback when
  // the admin leaves that field blank -- strips tags via a detached
  // element rather than a regex (regex-stripping HTML is never reliable).
  function plainTextExcerpt(html, maxLen) {
    var div = document.createElement("div");
    div.innerHTML = html;
    var text = (div.textContent || "").replace(/\s+/g, " ").trim();
    return text.length > maxLen ? text.slice(0, maxLen).trim() + "…" : text;
  }

  els.adminBlogForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var status = (e.submitter && e.submitter.getAttribute("data-status")) || "draft";
    var title = els.adminBlogTitleInput.value.trim();
    var slug = slugify(els.adminBlogSlugInput.value);
    var bodyHtml = els.adminBlogBodyInput.innerHTML.trim();
    if (!title || !slug || !bodyHtml) {
      els.adminBlogFormStatus.textContent = "Title, slug, and body are all required.";
      els.adminBlogFormStatus.className = "admin-status is-error";
      els.adminBlogFormStatus.hidden = false;
      return;
    }
    els.adminBlogSlugInput.value = slug;

    var postId = els.adminBlogPostId.value;
    var isNew = !blogPostsCache.some(function (p) { return p.id === postId; });
    els.adminBlogSaveDraftBtn.disabled = true;
    els.adminBlogPublishBtn.disabled = true;
    els.adminBlogFormStatus.hidden = true;

    var coverUploadPromise = pendingBlogCoverBlob
      ? firebase.storage().ref("blog-images/" + postId + "/cover.jpg").put(pendingBlogCoverBlob, { contentType: "image/jpeg" })
          .then(function (snap) { return snap.ref.getDownloadURL(); })
      : Promise.resolve(els.adminBlogCoverPreview.hidden ? "" : els.adminBlogCoverPreview.src);

    coverUploadPromise.then(function (coverURL) {
      var patch = {
        title: title,
        slug: slug,
        body: bodyHtml,
        excerpt: els.adminBlogExcerptInput.value.trim() || plainTextExcerpt(bodyHtml, 200),
        coverImageURL: coverURL || "",
        authorName: els.adminBlogAuthorInput.value.trim() || currentUser.displayName || currentUser.email || "The Music Video Guy",
        // Editable date, not just "whenever Save happened" -- lets a post be
        // backdated/postdated (e.g. importing older writeups). Set on every
        // save regardless of draft/published, since it's "the date this
        // post is/will be dated," not specifically a publish-event log.
        publishedAt: parseDateInputValue(els.adminBlogDateInput.value),
        status: status,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      if (isNew) patch.createdAt = firebase.firestore.FieldValue.serverTimestamp();
      return db.collection("blogPosts").doc(postId).set(patch, { merge: true });
    }).then(function () {
      pendingBlogCoverBlob = null;
      return loadBlogPostsAdmin();
    }).then(function () {
      closeBlogEditorPage();
      showAdminBlogList();
      els.adminBlogListStatus.textContent = status === "published" ? "Published." : "Draft saved.";
      els.adminBlogListStatus.className = "admin-status";
      els.adminBlogListStatus.hidden = false;
    }).catch(function (err) {
      console.error("Saving blog post failed:", err);
      els.adminBlogFormStatus.textContent = "Couldn't save: " + err.message;
      els.adminBlogFormStatus.className = "admin-status is-error";
      els.adminBlogFormStatus.hidden = false;
    }).finally(function () {
      els.adminBlogSaveDraftBtn.disabled = false;
      els.adminBlogPublishBtn.disabled = false;
    });
  });

  // Jumps straight to editing a specific entry (e.g. from the lightbox's
  // admin Edit button) without reading the entire ~13k-doc `videos`
  // collection just to populate one form -- fetches only that one document.
  function openAdminEditForRow(rowNum) {
    state.adminReturnView = "lightbox";
    closeLightbox();
    showAdminForm(null);
    openAdminModalChrome();
    els.adminFormTitle.textContent = "Loading…";
    els.adminFormSaveBtn.disabled = true;
    // showAdminForm(null) just rendered an EMPTY form while this fetch is in
    // flight -- clicking "Search YouTube for this video" in that window reads
    // blank Artist/Song fields and searches for just "music video". Disabled
    // until the real row data lands (showAdminForm(doc.data()) re-enables it).
    els.adminYoutubeSearchBtn.disabled = true;
    db.collection("videos").doc(rowNum).get().then(function (doc) {
      if (!doc.exists) {
        els.adminFormTitle.textContent = "Entry not found";
        els.adminFormStatus.textContent = "No entry with rowNum " + rowNum + ".";
        els.adminFormStatus.className = "admin-status is-error";
        els.adminFormStatus.hidden = false;
        return;
      }
      showAdminForm(doc.data());
    }).catch(function (err) {
      console.error("Admin single-entry load failed:", err);
      els.adminFormTitle.textContent = "Couldn't load entry";
      els.adminFormStatus.textContent = err.message;
      els.adminFormStatus.className = "admin-status is-error";
      els.adminFormStatus.hidden = false;
      els.adminFormSaveBtn.disabled = false;
    });
  }

  // Removes a row from state.rows and re-derives everything the public UI
  // shows from it -- no network fetch, mirrors what a real reload would do
  // but working off the locally-patched array. Skips applyDeepLinkFromHash()
  // deliberately: the row that hash might reference no longer exists.
  function removeRowAndRerender(rowNum) {
    state.rows = state.rows.filter(function (r) { return r.rowNum !== rowNum; });
    saveCache(state.rows);
    buildCategoryChips(state.rows);
    updateCategoryChipsActive();
    buildYearOptions(state.rows);
    els.yearFilter.value = state.year;
    buildGenreOptions(state.rows);
    els.genreFilter.value = state.genre;
    buildCountryOptions(state.rows);
    els.countryFilter.value = state.country;
    updateSubtitleStats(state.rows);
    state.recentSet = computeRecentSet(state.rows);
    renderLatestStrip(state.rows);
    renderFeaturedStrip(state.rows);
    renderRecentList(state.rows);
    renderFavoritesStrip(state.rows);
    renderSpotlightSidebar(state.rows);
    renderExtraPicksSections(state.rows);
    renderDiscoverSection(state.rows);
    render();
  }

  // Deletes straight from wherever a single entry is being viewed
  // (admin-only) -- single-doc delete, same cost profile as the Edit
  // button. Removing it from state.rows makes it disappear from the
  // current page immediately; clearing the URL hash stops a stale #row-N
  // link from trying to reopen it. Auto-publishes afterward (matches
  // add/edit/bulk import) -- lands on the admin landing screen with the
  // publish result shown, rather than silently leaving it unpublished.
  // closeModalFn closes whatever view the delete was triggered from (the
  // lightbox, or TV Mode) before showing the admin landing confirmation.
  function deleteRowByAdmin(rowNum, label, closeModalFn) {
    if (!window.confirm('Delete "' + label + '"? This can\'t be undone.')) return;
    db.collection("videos").doc(rowNum).delete().then(function () {
      logAdminAction("delete-video", label, { rowNum: rowNum });
      closeModalFn();
      removeRowAndRerender(rowNum);
      removeAdminRowLocal(rowNum);
      if (history.replaceState) history.replaceState(null, "", location.pathname + location.search);
      state.adminReturnView = "landing";
      showAdminLanding();
      openAdminModalChrome();
      els.adminLandingStatus.textContent = 'Deleted "' + label + '". Publishing…';
      els.adminLandingStatus.className = "admin-status";
      els.adminLandingStatus.hidden = false;
      return publishSnapshot().then(function (result) {
        els.adminLandingStatus.textContent = 'Deleted "' + label + '". Published ' + result.count + " entries to the live site.";
      }).catch(function (err) {
        console.error("Publish failed:", err);
        els.adminLandingStatus.textContent = 'Deleted "' + label + '". (Publish failed: ' + err.message + " -- use the Publish button to retry.)";
        els.adminLandingStatus.className = "admin-status is-error";
      });
    }).catch(function (err) {
      console.error("Admin delete failed:", err);
      alert("Delete failed: " + err.message);
    });
  }

  function deleteRowFromLightbox(rowNum, label) {
    deleteRowByAdmin(rowNum, label, closeLightbox);
  }

  // Cancel/Back from the form or bulk-import subview -- returns to wherever
  // it was entered from, without fabricating a partial list if Manage
  // Entries was never loaded.
  function returnFromAdminSubview() {
    // "list" means this form/bulk-import view was reached via a
    // manage-entries.html deep link (see applyAdminDeepLink()) -- there's
    // no in-modal list to go back to anymore, so send them back to that
    // page instead.
    if (state.adminReturnView === "list") location.href = "manage-entries.html";
    else showAdminLanding();
  }

  // Reserves `count` sequential rowNums atomically via meta/counters, so
  // Add Entry / Bulk Import can assign fresh IDs without ever scanning the
  // `videos` collection for the current max.
  function reserveRowNums(count) {
    var counterRef = db.collection("meta").doc("counters");
    return db.runTransaction(function (tx) {
      return tx.get(counterRef).then(function (doc) {
        var next = doc.exists && doc.data().nextRowNum ? doc.data().nextRowNum : 1;
        var reserved = [];
        for (var i = 0; i < count; i++) reserved.push(String(next + i));
        tx.set(counterRef, { nextRowNum: next + count }, { merge: true });
        return reserved;
      });
    });
  }

  // Updates the already-loaded state.adminRows in place instead of re-reading
  // the entire ~13k-doc collection after every single add/edit/delete --
  // Manage Entries only needs display fields (not the Firestore-only
  // featureAt/spotlightAt/createdAt/updatedAt bookkeeping), so a plain local
  // merge keeps the list accurate without another network read.
  function upsertAdminRowLocal(rowNum, fields) {
    var plain = {
      rowNum: rowNum, artist: fields.artist, song: fields.song, director: fields.director,
      submitterEmail: fields.submitterEmail,
      category: fields.category, youtube: fields.youtube, vimeo: fields.vimeo, vimeoThumb: fields.vimeoThumb,
      mvg: fields.mvg, year: fields.year,
      releaseDate: fields.releaseDate, studio: fields.studio, producer: fields.producer,
      dp: fields.dp, editor: fields.editor, choreographer: fields.choreographer, country: fields.country,
      genres: fields.genres, description: fields.description, flavorTextOverride: fields.flavorTextOverride,
      feature: fields.feature, spotlight: fields.spotlight,
      sponsored: fields.sponsored, backdoor: fields.backdoor
    };
    var idx = -1;
    for (var i = 0; i < state.adminRows.length; i++) {
      if (state.adminRows[i].rowNum === rowNum) { idx = i; break; }
    }
    if (idx === -1) state.adminRows.push(plain); else state.adminRows[idx] = plain;
  }

  function removeAdminRowLocal(rowNum) {
    state.adminRows = state.adminRows.filter(function (r) { return r.rowNum !== rowNum; });
  }

  function showAdminForm(row) {
    state.adminSubmissionId = null; // set again by the Submissions queue's Edit button
    els.adminLandingView.hidden = true;
    els.adminSubmissionsView.hidden = true;
    els.adminBulkView.hidden = true;
    els.adminVoteRoundsView.hidden = true;
    els.adminGraphicsView.hidden = true;
    els.adminUsernamesView.hidden = true;
    els.adminForm.hidden = false;
    // The form itself doesn't scroll -- .lightbox-panel (its ancestor) does
    // (see styles.css), so resetting the form's own scrollTop was a no-op
    // that left the panel wherever a previous admin session had scrolled it,
    // e.g. reopening Edit Entry mid-scroll from a prior long form. Same
    // pattern every other modal already uses (openAdminModalChrome() etc).
    els.adminModal.querySelector(".lightbox-panel").scrollTop = 0;
    els.adminFormStatus.hidden = true;
    els.adminFormSaveBtn.disabled = false;
    els.adminYoutubeSearchBtn.disabled = false;
    els.adminFormTitle.textContent = row ? "Edit Entry" : "Add Entry";
    els.adminFormDeleteBtn.hidden = !row;
    els.adminForm.reset();
    state.adminFormOriginal = row ? { feature: !!row.feature, spotlight: !!row.spotlight, sponsored: !!row.sponsored } : null;
    var f = els.adminForm;
    f.elements.rowNum.value = row ? row.rowNum : "";
    if (row) {
      ["artist", "song", "director", "submitterEmail", "category", "youtube", "vimeo", "mvg", "year", "releaseDate",
        "studio", "producer", "dp", "editor", "choreographer", "country", "description", "flavorTextOverride"].forEach(function (key) {
        if (f.elements[key]) f.elements[key].value = row[key] || "";
      });
      f.elements.genres.value = (row.genres || []).join(", ");
      f.elements.feature.checked = !!row.feature;
      f.elements.spotlight.checked = !!row.spotlight;
      f.elements.sponsored.checked = !!row.sponsored;
      f.elements.backdoor.checked = !!row.backdoor;
    }
  }

  // Ported from the Apps Script onEdit cap-eviction logic (see CHANGELOG) --
  // same algorithm, retargeted at Firestore documents instead of Sheet
  // ranges. Docs with no timestamp sort as oldest (see reconcile-caps.js).
  function enforceCap(field, timestampField, cap) {
    return db.collection("videos").where(field, "==", true).get().then(function (snap) {
      if (snap.size <= cap) return;
      var docs = snap.docs.slice().sort(function (a, b) {
        var ta = a.data()[timestampField], tb = b.data()[timestampField];
        var ma = ta ? ta.toMillis() : 0;
        var mb = tb ? tb.toMillis() : 0;
        if (ma !== mb) return ma - mb;
        return parseInt(a.data().rowNum, 10) - parseInt(b.data().rowNum, 10);
      });
      var toEvict = docs.slice(0, docs.length - cap);
      var batch = db.batch();
      toEvict.forEach(function (d) {
        var patch = {};
        patch[field] = false;
        patch[timestampField] = null;
        patch.updatedAt = firebase.firestore.FieldValue.serverTimestamp();
        batch.update(d.ref, patch);
      });
      return batch.commit();
    });
  }

  // ---- Publish snapshot ------------------------------------------------
  // Reads the full `videos` collection and republishes catalog/snapshot.json
  // in Cloud Storage -- the file the public site actually reads (see
  // SNAPSHOT_URL/fetchData()). Admin-only per Storage rules.
  function publishSnapshot() {
    return db.collection("videos").get().then(function (snap) {
      var rows = snap.docs.map(function (doc) {
        var d = doc.data();
        return {
          rowNum: d.rowNum || "",
          artist: d.artist || "",
          song: d.song || "",
          director: d.director || "",
          category: d.category || "",
          youtube: d.youtube || "",
          vimeo: d.vimeo || "",
          vimeoThumb: d.vimeoThumb || "",
          mvg: d.mvg || "",
          year: d.year || "",
          releaseDate: d.releaseDate || "",
          studio: d.studio || "",
          producer: d.producer || "",
          dp: d.dp || "",
          editor: d.editor || "",
          choreographer: d.choreographer || "",
          country: d.country || "",
          genres: d.genres || [],
          description: d.description || "",
          flavorTextOverride: d.flavorTextOverride || "",
          feature: !!d.feature,
          spotlight: !!d.spotlight,
          sponsored: !!d.sponsored,
          backdoor: !!d.backdoor,
          // Set by runThumbCheckScan()/recheckSingleThumb() below -- excluded
          // from Discover's random pool (see sampleDiscoverRows()) until
          // fixed, surfaced for review on the admin-only Thumbnail Check
          // page instead.
          brokenThumb: !!d.brokenThumb,
          // Epoch millis, when known -- powers the age-bucketed Latest
          // Submissions sampling (see ageBucketSample()). Only set via
          // FieldValue.serverTimestamp() on new-doc creation, so older/
          // imported entries may lack it; ageBucketSample() falls back to
          // treating those as residual/undated rather than failing.
          createdAt: d.createdAt ? d.createdAt.toMillis() : null,
          // The uploader's own YouTube description/tags, backfilled via
          // scripts/backfill-youtube-metadata.js -- published standalone
          // (not just folded into searchHaystack below) so Advanced
          // Search's list cards can show it as a fallback description for
          // entries with no curated description of our own.
          youtubeSearchText: d.youtubeSearchText || "",
          searchHaystack: [d.artist, d.song, d.director, d.producer, d.dp, d.editor, d.choreographer, d.studio, d.description, d.youtubeSearchText].join(" ").toLowerCase()
        };
      });
      // Firestore's collection get() doesn't guarantee row order -- sort by
      // rowNum ascending (matching the original CSV's stable order) so
      // downstream consumers that rely on a deterministic row order (e.g.
      // generate-seo-pages.js's slug-collision numbering) don't have entries
      // randomly swap URLs between publishes.
      rows.sort(function (a, b) { return parseInt(a.rowNum, 10) - parseInt(b.rowNum, 10); });
      var jsonBlob = new Blob([JSON.stringify(rows)], { type: "application/json" });
      var ref = firebase.storage().ref("catalog/snapshot.json");
      // Gzip before upload -- the JSON is highly repetitive (same field names
      // on every row) and compresses to roughly a quarter of its raw size,
      // which matters a lot for visitors on slow/mobile connections. Browsers
      // decompress Content-Encoding: gzip transparently, so fetchData() needs
      // no changes on the read side. Falls back to an uncompressed upload on
      // browsers without CompressionStream (Safari < 16.4) rather than
      // failing the publish outright.
      var uploadPromise = window.CompressionStream
        ? new Response(jsonBlob.stream().pipeThrough(new CompressionStream("gzip"))).blob().then(function (gzBlob) {
            return ref.put(gzBlob, { cacheControl: "public, max-age=300", contentType: "application/json", contentEncoding: "gzip" });
          })
        : ref.put(jsonBlob, { cacheControl: "public, max-age=300", contentType: "application/json" });
      return uploadPromise.then(function () {
        return { count: rows.length };
      });
    });
  }

  // ---- Thumbnail Check (admin-only maintenance page) ---------------------
  // YouTube returns one fixed, byte-identical placeholder image (a gray
  // rounded box with an ellipsis, "no thumbnail available") for any video ID
  // whose thumbnail doesn't exist -- confirmed by fetching mqdefault.jpg for
  // two different nonexistent IDs and comparing hashes; both come back
  // identical. That determinism is what makes automatic detection reliable:
  // hash the fetched bytes and compare against this one known value, rather
  // than guessing from pixel content (which risks false positives on
  // legitimately plain/gray thumbnails).
  var YT_NO_THUMB_SHA256 = "20e9aab22032d85684d7d916a1013f7c577a132a5b10ea3fd3578e8d0b28a711";

  function sha256Hex(buffer) {
    return crypto.subtle.digest("SHA-256", buffer).then(function (hash) {
      var bytes = new Uint8Array(hash);
      var hex = "";
      for (var i = 0; i < bytes.length; i++) {
        var h = bytes[i].toString(16);
        hex += h.length === 1 ? "0" + h : h;
      }
      return hex;
    });
  }

  // "Broken thumbnail" covers three cases: no video link at all (nothing to
  // derive a thumbnail from), a Vimeo entry that never got its oEmbed thumb
  // cached (see fetchVimeoThumbnail()), or a YouTube entry whose mqdefault.jpg
  // hashes to the known placeholder above. A fetch/network hiccup resolves
  // to "not broken" rather than flagging it -- a transient failure here
  // shouldn't wrongly pull a fine video out of Discover.
  function checkRowThumbBroken(row) {
    var ref = getRowVideoRef(row);
    if (!ref) return Promise.resolve(true);
    if (ref.provider === "vimeo") return Promise.resolve(!row.vimeoThumb);
    return fetch("https://i.ytimg.com/vi/" + ref.id + "/mqdefault.jpg")
      .then(function (res) { return res.ok ? res.arrayBuffer() : null; })
      .then(function (buf) { return buf ? sha256Hex(buf).then(function (hex) { return hex === YT_NO_THUMB_SHA256; }) : false; })
      .catch(function () { return false; });
  }

  // Runs `worker` over `items` with at most `limit` in flight at once --
  // scanning ~13k thumbnails one at a time would take far too long, but
  // firing all of them simultaneously would be an unreasonable burst against
  // i.ytimg.com. onProgress fires after each completion (done, total).
  function runWithConcurrency(items, limit, worker, onProgress) {
    return new Promise(function (resolve) {
      if (!items.length) { resolve([]); return; }
      var results = new Array(items.length);
      var next = 0;
      var doneCount = 0;
      function pump() {
        if (next >= items.length) return;
        var i = next++;
        worker(items[i], i).then(function (r) {
          results[i] = r;
          doneCount++;
          if (onProgress) onProgress(doneCount, items.length);
          if (doneCount === items.length) resolve(results);
          else pump();
        });
      }
      for (var k = 0; k < Math.min(limit, items.length); k++) pump();
    });
  }

  function writeThumbCheckFlags(changed) {
    if (!changed.length) return Promise.resolve();
    var chunks = [];
    for (var i = 0; i < changed.length; i += BULK_BATCH_SIZE) chunks.push(changed.slice(i, i + BULK_BATCH_SIZE));
    var chain = Promise.resolve();
    chunks.forEach(function (chunk) {
      chain = chain.then(function () {
        var batch = db.batch();
        chunk.forEach(function (c) {
          batch.set(db.collection("videos").doc(c.rowNum), { brokenThumb: c.broken ? true : firebase.firestore.FieldValue.delete() }, { merge: true });
        });
        return batch.commit();
      });
    });
    return chain;
  }

  function updateThumbCheckBadge() {
    var n = state.rows.filter(function (r) { return r.brokenThumb; }).length;
    els.sidebarThumbCheckBadge.hidden = n === 0;
    els.sidebarThumbCheckBadge.textContent = n > 99 ? "99+" : String(n);
  }

  function thumbCheckItemHtml(row) {
    var thumbAlt = escapeHtml((row.song || "Untitled") + (row.artist ? " — " + row.artist : ""));
    var thumb = videoThumbImgHtml(row, thumbAlt);
    // Quoting each field separately (exact-phrase search, per YouTube Data
    // API's own q-parameter syntax) instead of one bare "Artist Song"
    // string measurably fixes relevance: an unquoted query lets the API
    // match on individual common words -- e.g. "The Hearing George as a
    // Boy" surfaced hearing-aid ads and Peppa Pig episodes about George's
    // hearing, nothing related to the actual band. Quoted as "The Hearing"
    // "George as a Boy", the real video is result #1. Confirmed against
    // the live API, not just theory.
    var query = thumbCheckSearchQuery(row);
    var label = ((row.artist || "") + " — " + (row.song || "")).trim();
    return (
      '<div class="thumb-check-item">' +
      '<div class="thumb-check-item-main">' +
      '<div class="thumb-check-item-thumb">' + (thumb || '<span class="thumb-check-item-noimg">No thumbnail</span>') + "</div>" +
      '<div class="thumb-check-item-info">' +
      '<div class="thumb-check-item-song">' + escapeHtml(row.song || "(untitled)") + "</div>" +
      '<div class="thumb-check-item-artist">' + escapeHtml(row.artist || "") + (row.director ? " &middot; Dir. " + escapeHtml(row.director) : "") + "</div>" +
      "</div>" +
      '<div class="thumb-check-item-actions">' +
      '<button type="button" class="admin-row-btn" data-recheck-row="' + escapeHtml(row.rowNum) + '">Recheck</button>' +
      '<button type="button" class="admin-row-btn" data-search-row="' + escapeHtml(row.rowNum) + '" data-query="' + escapeHtml(query) + '">Find replacement</button>' +
      '<button type="button" class="admin-row-btn" data-fix-row="' + escapeHtml(row.rowNum) + '">Edit manually</button>' +
      '<button type="button" class="admin-row-btn admin-row-btn-danger" data-delete-row="' + escapeHtml(row.rowNum) + '" data-label="' + escapeHtml(label || "this entry") + '">Delete</button>' +
      "</div>" +
      "</div>" +
      '<div class="thumb-check-item-candidates" hidden></div>' +
      "</div>"
    );
  }

  // Reads straight from Firestore's live `videos` collection (admin-only,
  // per firestore.rules -- fine here since this whole page already is)
  // rather than filtering state.rows (built from the published snapshot,
  // see publishSnapshot()). The snapshot file carries a 5-minute HTTP
  // cache-control for every OTHER visitor's sake, which previously meant a
  // scan's results could vanish on the very next reload/revisit until that
  // cache window passed -- a live query has no such lag, so results are
  // immediately and durably visible regardless of when you come back.
  function fetchBrokenThumbRows() {
    return db.collection("videos").where("brokenThumb", "==", true).get().then(function (snap) {
      return snap.docs.map(function (doc) {
        var d = doc.data();
        if (!d.rowNum) d.rowNum = doc.id;
        return d;
      });
    });
  }

  function renderThumbCheckPage() {
    els.thumbCheckGrid.innerHTML = '<p class="admin-empty">Loading…</p>';
    els.thumbCheckEmpty.hidden = true;
    els.thumbCheckSearchAllBtn.hidden = true;
    fetchBrokenThumbRows().then(function (rows) {
      els.thumbCheckEmpty.hidden = !!rows.length;
      els.thumbCheckGrid.innerHTML = rows.length ? rows.map(thumbCheckItemHtml).join("") : "";
      els.thumbCheckSearchAllBtn.hidden = !rows.length;
    }).catch(function (err) {
      console.error("Loading Thumbnail Check failed:", err);
      els.thumbCheckGrid.innerHTML = '<p class="admin-empty">Couldn’t load: ' + escapeHtml(err.message) + "</p>";
    });
  }

  // Removes just one row's card from the gallery instead of re-rendering
  // the whole grid (see recheckSingleThumb()/applyThumbCheckReplacement()
  // below) -- a full renderThumbCheckPage() would also blow away every
  // OTHER row's already-loaded "Find replacement" candidates, which is
  // exactly what was silently burning API quota: fix one entry mid-batch
  // and every other row's search results (and the quota spent getting
  // them) vanished with it, unusable, before they could be reviewed.
  function removeThumbCheckItem(rowNum) {
    var btn = els.thumbCheckGrid.querySelector('[data-recheck-row="' + rowNum + '"]');
    var item = btn ? btn.closest(".thumb-check-item") : null;
    if (item) item.remove();
    els.thumbCheckEmpty.hidden = !!els.thumbCheckGrid.querySelector(".thumb-check-item");
  }

  // Same underlying delete as deleteRowByAdmin() (Firestore delete + the
  // usual local-state cleanup + republish), but deliberately doesn't reuse
  // it directly -- that function ends by opening the admin modal onto its
  // landing screen, which makes sense from the lightbox/edit-form entry
  // points it was built for, but would be a jarring detour from this page.
  // Drops just this one row via removeThumbCheckItem() instead, same as
  // recheck/apply-replacement, so it stays put and every other row's
  // loaded candidates are undisturbed.
  function deleteThumbCheckRow(rowNum, label) {
    if (!window.confirm('Delete "' + label + '"? This can\'t be undone.')) return;
    db.collection("videos").doc(rowNum).delete().then(function () {
      removeRowAndRerender(rowNum);
      removeAdminRowLocal(rowNum);
      removeThumbCheckItem(rowNum);
      return publishSnapshot();
    }).catch(function (err) {
      console.error("Thumbnail Check delete failed:", err);
      alert("Delete failed: " + err.message);
    });
  }

  function recheckSingleThumb(rowNum) {
    var btn = els.thumbCheckGrid.querySelector('[data-recheck-row="' + rowNum + '"]');
    if (btn) { btn.disabled = true; btn.textContent = "Checking…"; }
    var brokenResult;
    db.collection("videos").doc(rowNum).get().then(function (doc) {
      if (!doc.exists) return Promise.resolve(false);
      var row = doc.data();
      row.rowNum = rowNum;
      return checkRowThumbBroken(row);
    }).then(function (broken) {
      brokenResult = broken;
      return writeThumbCheckFlags([{ rowNum: rowNum, broken: broken }]);
    }).then(function () {
      // Also patch state.rows/cache if that row happens to be loaded, so
      // the rest of the site (Discover in particular) reflects the change
      // immediately in this session -- purely a nice-to-have, the gallery
      // itself no longer depends on this for correctness (see
      // fetchBrokenThumbRows() above).
      var cached = state.rows.filter(function (r) { return r.rowNum === rowNum; })[0];
      if (cached) {
        cached.brokenThumb = brokenResult;
        saveCache(state.rows);
      }
      if (brokenResult) {
        if (btn) { btn.disabled = false; btn.textContent = "Recheck"; }
      } else {
        removeThumbCheckItem(rowNum);
      }
      return publishSnapshot();
    }).catch(function (err) {
      console.error("Thumbnail recheck failed:", err);
      if (btn) { btn.disabled = false; btn.textContent = "Recheck"; }
    });
  }

  // Each field quoted separately -- see the comment at its call site
  // (thumbCheckItemHtml()) for why. `row` needn't be a full doc, just
  // needs artist/song.
  function thumbCheckSearchQuery(row) {
    var parts = [];
    if (row.artist) parts.push('"' + row.artist + '"');
    if (row.song) parts.push('"' + row.song + '"');
    return parts.join(" ");
  }

  // ---- "Find replacement" -- YouTube search for a broken entry ----------
  // The two usual causes of a broken thumbnail here are a bad video ID or
  // the original upload having been taken down and re-uploaded elsewhere --
  // both mean the *correct* video is unknowable without a search, and a
  // script guessing wrong (a cover, a lyric video, a fan reupload) would
  // silently corrupt a real entry. So this stays a human-in-the-loop pick,
  // not a one-click auto-fix: search, show candidates, admin clicks the
  // right one. Client-side key -- restricted (HTTP referrer + API
  // restriction) in Cloud Console rather than secret, same trust model as
  // the Firebase config above; this project has no server layer to proxy
  // it through.
  var YOUTUBE_SEARCH_API_KEY = "AIzaSyBCjFAxZEVXdDWC_HLQnZCV0ihXW-B2eBk";

  function searchYouTubeCandidates(query) {
    var url = "https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=5&q=" +
      encodeURIComponent(query) + "&key=" + YOUTUBE_SEARCH_API_KEY;
    return fetch(url).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          throw new Error((body.error && body.error.message) || ("HTTP " + res.status));
        });
      }
      return res.json();
    }).then(function (data) {
      return (data.items || []).map(function (item) {
        var thumbs = item.snippet.thumbnails;
        return {
          videoId: item.id.videoId,
          title: item.snippet.title,
          channel: item.snippet.channelTitle,
          // medium (320x180) reads clearly enough to actually judge a match
          // against the default 120x90 -- falls back if a result somehow
          // lacks it.
          thumb: (thumbs.medium || thumbs.default).url
        };
      });
    });
  }

  // Returns the search promise (rather than firing-and-forgetting it) so
  // the bulk "Find replacements" flow below can run these with bounded
  // concurrency and know when a batch has actually finished.
  function runThumbCheckReplacementSearch(btn) {
    var query = btn.getAttribute("data-query");
    var panel = btn.closest(".thumb-check-item").querySelector(".thumb-check-item-candidates");
    panel.hidden = false;
    panel.innerHTML = '<p class="admin-empty">Searching…</p>';
    btn.disabled = true;
    return searchYouTubeCandidates(query).then(function (candidates) {
      btn.disabled = false;
      if (!candidates.length) { panel.innerHTML = '<p class="admin-empty">No results.</p>'; return; }
      var rowNum = btn.getAttribute("data-search-row");
      panel.innerHTML = candidates.map(function (c) {
        var fullLabel = c.title + " — " + c.channel;
        var watchUrl = "https://www.youtube.com/watch?v=" + c.videoId;
        return '<div class="thumb-check-candidate">' +
          '<button type="button" class="thumb-check-candidate-select" data-use-candidate="1" data-row="' + escapeHtml(rowNum) + '" data-video-id="' + escapeHtml(c.videoId) + '" title="' + escapeHtml(fullLabel) + '">' +
          '<img src="' + escapeHtml(c.thumb) + '" alt="" loading="lazy">' +
          '<span class="thumb-check-candidate-info">' +
          '<span class="thumb-check-candidate-title">' + escapeHtml(c.title) + '</span>' +
          '<span class="thumb-check-candidate-channel">' + escapeHtml(c.channel) + '</span>' +
          "</span>" +
          "</button>" +
          '<a class="thumb-check-candidate-open" href="' + escapeHtml(watchUrl) + '" target="_blank" rel="noopener noreferrer" title="Open on YouTube in a new tab" aria-label="Open on YouTube in a new tab">↗</a>' +
          "</div>";
      }).join("");
    }).catch(function (err) {
      console.error("YouTube search failed:", err);
      btn.disabled = false;
      panel.innerHTML = '<p class="admin-empty">Search failed: ' + escapeHtml(err.message) + "</p>";
    });
  }

  function applyThumbCheckReplacement(btn) {
    var rowNum = btn.getAttribute("data-row");
    var videoId = btn.getAttribute("data-video-id");
    var panel = btn.closest(".thumb-check-item-candidates");
    panel.innerHTML = '<p class="admin-empty">Saving…</p>';
    var newUrl = "https://www.youtube.com/watch?v=" + videoId;
    db.collection("videos").doc(rowNum).set({ youtube: newUrl }, { merge: true }).then(function () {
      return checkRowThumbBroken({ youtube: newUrl });
    }).then(function (stillBroken) {
      return writeThumbCheckFlags([{ rowNum: rowNum, broken: stillBroken }]).then(function () { return stillBroken; });
    }).then(function (stillBroken) {
      var cached = state.rows.filter(function (r) { return r.rowNum === rowNum; })[0];
      if (cached) { cached.youtube = newUrl; cached.brokenThumb = stillBroken; saveCache(state.rows); }
      return publishSnapshot().then(function () { return stillBroken; });
    }).then(function (stillBroken) {
      if (stillBroken) {
        panel.innerHTML = '<p class="admin-empty">Saved, but the thumbnail still isn’t loading — try another result, or fix it manually.</p>';
      } else {
        removeThumbCheckItem(rowNum); // fixed -- drop just this row, every other loaded panel stays put
      }
    }).catch(function (err) {
      console.error("Applying replacement failed:", err);
      panel.innerHTML = '<p class="admin-empty">Save failed: ' + escapeHtml(err.message) + "</p>";
    });
  }

  els.thumbCheckGrid.addEventListener("click", function (e) {
    var fixBtn = e.target.closest("[data-fix-row]");
    if (fixBtn) { openAdminEditForRow(fixBtn.getAttribute("data-fix-row")); return; }
    var recheckBtn = e.target.closest("[data-recheck-row]");
    if (recheckBtn) { recheckSingleThumb(recheckBtn.getAttribute("data-recheck-row")); return; }
    var searchBtn = e.target.closest("[data-search-row]");
    if (searchBtn) { runThumbCheckReplacementSearch(searchBtn); return; }
    var useBtn = e.target.closest("[data-use-candidate]");
    if (useBtn) { applyThumbCheckReplacement(useBtn); return; }
    var deleteBtn = e.target.closest("[data-delete-row]");
    if (deleteBtn) deleteThumbCheckRow(deleteBtn.getAttribute("data-delete-row"), deleteBtn.getAttribute("data-label"));
  });

  // Runs "Find replacement" for every listed entry (up to 100) instead of
  // clicking it row by row -- still never applies anything on its own,
  // just pre-loads every candidate list so picking the right one is a
  // scroll-and-click per row rather than search-then-scroll-then-click.
  // Each search.list call costs 100 YouTube Data API quota units (10,000/
  // day free) -- 100 of them is effectively a whole day's quota in one
  // click, so this confirms the real count and cost before running.
  els.thumbCheckSearchAllBtn.addEventListener("click", function () {
    var searchBtns = Array.prototype.slice.call(els.thumbCheckGrid.querySelectorAll("[data-search-row]")).slice(0, 100);
    if (!searchBtns.length) return;
    var units = searchBtns.length * 100;
    if (!window.confirm(
      "Search YouTube for all " + searchBtns.length + " entries shown? This uses about " + units +
      " of your daily API quota units (10,000/day on the free tier)."
    )) return;
    els.thumbCheckSearchAllBtn.disabled = true;
    els.thumbCheckSearchAllBtn.textContent = "Searching 0 / " + searchBtns.length + "…";
    var done = 0;
    runWithConcurrency(searchBtns, 5, function (btn) {
      return runThumbCheckReplacementSearch(btn).then(function () {
        done++;
        els.thumbCheckSearchAllBtn.textContent = "Searching " + done + " / " + searchBtns.length + "…";
      });
    }).then(function () {
      els.thumbCheckSearchAllBtn.disabled = false;
      els.thumbCheckSearchAllBtn.textContent = "Find replacements for all (up to 100)";
    });
  });

  // Newest-first by createdAt (only set via FieldValue.serverTimestamp() on
  // new-doc creation, see publishSnapshot()'s own comment on that field) --
  // rows without it (older/imported entries that pre-date timestamp
  // tracking) sort to the end rather than being excluded outright, so a
  // catalog that's mostly untimestamped still returns *some* 100 rows
  // instead of an empty set.
  function pickMostRecentRows(rows, n) {
    return rows.slice().sort(function (a, b) {
      var at = a.createdAt || 0, bt = b.createdAt || 0;
      return bt - at;
    }).slice(0, n);
  }

  var thumbCheckScanning = false;
  function runThumbCheckScan(candidates, btn) {
    if (thumbCheckScanning) return;
    thumbCheckScanning = true;
    els.thumbCheckScanBtn.disabled = true;
    els.thumbCheckScanRecentBtn.disabled = true;
    els.thumbCheckStatus.hidden = false;
    els.thumbCheckStatus.className = "admin-status";
    els.thumbCheckStatus.textContent = "Scanning 0 / " + candidates.length + "…";
    runWithConcurrency(candidates, 24, checkRowThumbBroken, function (done, total) {
      els.thumbCheckStatus.textContent = "Scanning " + done + " / " + total + "…";
    }).then(function (results) {
      var changed = [];
      candidates.forEach(function (row, i) {
        var broken = !!results[i];
        if (!!row.brokenThumb !== broken) {
          row.brokenThumb = broken;
          changed.push({ rowNum: row.rowNum, broken: broken });
        }
      });
      els.thumbCheckStatus.textContent = "Saving " + changed.length + " change(s)…";
      return writeThumbCheckFlags(changed).then(function () { return changed.length; });
    }).then(function (changedCount) {
      saveCache(state.rows);
      return publishSnapshot().then(function () { return changedCount; });
    }).then(function (changedCount) {
      thumbCheckScanning = false;
      els.thumbCheckScanBtn.disabled = false;
      els.thumbCheckScanRecentBtn.disabled = false;
      renderThumbCheckPage();
      var newlyBroken = candidates.filter(function (r) { return r.brokenThumb; }).length;
      els.thumbCheckStatus.textContent = "Scan complete (" + candidates.length + " checked, " + changedCount + " changed) — " +
        newlyBroken + " broken thumbnail" + (newlyBroken === 1 ? "" : "s") + " among them.";
    }).catch(function (err) {
      console.error("Thumbnail scan failed:", err);
      thumbCheckScanning = false;
      els.thumbCheckScanBtn.disabled = false;
      els.thumbCheckScanRecentBtn.disabled = false;
      els.thumbCheckStatus.textContent = "Scan failed: " + err.message;
      els.thumbCheckStatus.className = "admin-status is-error";
    });
  }

  els.thumbCheckScanBtn.addEventListener("click", function () {
    runThumbCheckScan(state.rows);
  });

  els.thumbCheckScanRecentBtn.addEventListener("click", function () {
    runThumbCheckScan(pickMostRecentRows(state.rows, 100));
  });

  // ---- Member Management (admin-only) ------------------------------------
  // members/{uid} is the account directory this page lists: kept current
  // going forward by every client self-writing its own doc each session
  // (captureMemberRecord(), called from onAuthStateChanged below), and
  // backfilled once -- safe to re-run -- via the backfillMembers Cloud
  // Function for accounts that signed in before this existed (see
  // firestore.rules/functions/index.js for why only a Function, with
  // Admin SDK access to the real Auth user list, can do that part).
  // Restrict/Ban write to the exact same mutedUsers/bannedUsers collections
  // the message board's own moderation panel already uses (see
  // startMsgBoardModListeners()/msgBoardMutedSet/msgBoardBannedSet above)
  // -- same effect everywhere those are checked (comments, profiles, DMs,
  // message board, edit suggestions), just reachable from here too.

  function captureMemberRecord(user) {
    var ref = db.collection("members").doc(user.uid);
    ref.get().then(function (doc) {
      var patch = {
        email: user.email || null,
        displayName: user.displayName || null,
        photoURL: user.photoURL || null,
        lastSignInAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      // Only ever set once -- a repeat visitor's session shouldn't reset
      // their join date to today. If backfillMembers already created this
      // doc from Auth's real creationTime, that's respected too (merge
      // just leaves createdAt untouched here since it's omitted).
      if (!doc.exists) patch.createdAt = firebase.firestore.FieldValue.serverTimestamp();
      return ref.set(patch, { merge: true });
    }).catch(function (err) {
      console.error("Capturing member record failed:", err);
    });
  }

  var memberList = [];

  function formatMemberDate(ts) {
    if (!ts || !ts.toDate) return "—";
    return ts.toDate().toLocaleDateString();
  }

  function memberRowHtml(m) {
    var name = m.displayName || m.email || "(no name)";
    var muted = !!msgBoardMutedSet[m.uid];
    var banned = !!msgBoardBannedSet[m.uid];
    var badges = "";
    if (banned) badges += ' <span class="member-badge member-badge-banned">Banned</span>';
    else if (muted) badges += ' <span class="member-badge member-badge-restricted">Restricted</span>';
    return (
      '<div class="member-row">' +
      '<img class="member-avatar" src="' + escapeHtml(m.photoURL || "") + '" alt="" loading="lazy">' +
      '<div class="member-info">' +
      '<div class="member-name">' + escapeHtml(name) + badges + "</div>" +
      '<div class="member-email">' + escapeHtml(m.email || "") + "</div>" +
      '<div class="member-meta">Joined ' + formatMemberDate(m.createdAt) + " &middot; Last seen " + formatMemberDate(m.lastSignInAt) + "</div>" +
      "</div>" +
      '<div class="member-actions">' +
      '<button type="button" class="admin-row-btn" data-member-restrict="' + escapeHtml(m.uid) + '" data-name="' + escapeHtml(name) + '">' + (muted ? "Unrestrict" : "Restrict") + "</button>" +
      '<button type="button" class="admin-row-btn admin-row-btn-danger" data-member-ban="' + escapeHtml(m.uid) + '" data-name="' + escapeHtml(name) + '">' + (banned ? "Unban" : "Ban") + "</button>" +
      '<button type="button" class="admin-row-btn" data-member-unjoin="' + escapeHtml(m.uid) + '" data-name="' + escapeHtml(name) + '">Unjoin</button>' +
      (m.email ? '<button type="button" class="admin-row-btn" data-member-message="' + escapeHtml(m.uid) + '" data-name="' + escapeHtml(name) + '" data-email="' + escapeHtml(m.email) + '">Message</button>' : "") +
      "</div>" +
      "</div>"
    );
  }

  function renderMembersFiltered() {
    var term = els.membersSearchInput.value.trim().toLowerCase();
    var rows = !term ? memberList : memberList.filter(function (m) {
      return (m.displayName || "").toLowerCase().indexOf(term) !== -1 ||
        (m.email || "").toLowerCase().indexOf(term) !== -1;
    });
    els.membersEmpty.hidden = !!rows.length;
    els.membersGrid.innerHTML = rows.map(memberRowHtml).join("");
  }

  // Capped at the 500 most recently active accounts -- Firestore has no
  // real full-text search, and pulling every account ever for a search box
  // isn't worth it at this site's scale. Search filters within this loaded
  // set (client-side, see renderMembersFiltered() above), not the whole
  // collection.
  function renderMembersPage() {
    els.membersGrid.innerHTML = '<p class="admin-empty">Loading…</p>';
    els.membersEmpty.hidden = true;
    db.collection("members").orderBy("lastSignInAt", "desc").limit(500).get().then(function (snap) {
      memberList = snap.docs.map(function (doc) {
        var d = doc.data();
        d.uid = doc.id;
        return d;
      });
      renderMembersFiltered();
    }).catch(function (err) {
      console.error("Loading members failed:", err);
      els.membersGrid.innerHTML = '<p class="admin-empty">Couldn’t load: ' + escapeHtml(err.message) + "</p>";
    });
  }

  els.membersSearchInput.addEventListener("input", renderMembersFiltered);

  // Fire-and-forget audit trail for the admin actions that change/remove
  // someone else's stuff (mute/ban/unjoin/delete). Never blocks or fails
  // the action it's logging -- a write to adminActions failing shouldn't
  // undo or hold up the thing that already happened.
  function logAdminAction(action, targetLabel, extra) {
    if (!currentUser) return;
    var doc = {
      action: action,
      actorUid: currentUser.uid,
      actorName: currentUser.displayName || currentUser.email || "",
      targetLabel: targetLabel || "",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (extra) for (var k in extra) doc[k] = extra[k];
    db.collection("adminActions").add(doc).catch(function (err) {
      console.error("Logging admin action failed:", err);
    });
  }

  function setMemberRestricted(uid, name, restrict) {
    var ref = db.collection("mutedUsers").doc(uid);
    var p = restrict
      ? ref.set({ mutedAt: firebase.firestore.FieldValue.serverTimestamp(), mutedBy: currentUser.uid, name: name })
      : ref.delete();
    return p.then(function () {
      logAdminAction(restrict ? "restrict" : "unrestrict", name, { targetUid: uid });
      renderMembersFiltered();
    }).catch(function (err) {
      console.error((restrict ? "Restrict" : "Unrestrict") + " failed:", err);
      alert((restrict ? "Restrict" : "Unrestrict") + " failed: " + err.message);
    });
  }

  function setMemberBanned(uid, name, ban) {
    var ref = db.collection("bannedUsers").doc(uid);
    if (!ban) {
      return ref.delete().then(function () {
        logAdminAction("unban", name, { targetUid: uid });
        renderMembersFiltered();
      }).catch(function (err) {
        console.error("Unban failed:", err);
        alert("Unban failed: " + err.message);
      });
    }
    if (!window.confirm("Ban " + name + "? This also deletes all of their existing messages.")) return;
    ref.set({
      bannedAt: firebase.firestore.FieldValue.serverTimestamp(),
      bannedBy: currentUser.uid,
      name: name
    }).then(function () {
      return db.collection("messages").where("authorUid", "==", uid).get();
    }).then(function (snap) {
      if (snap.empty) return;
      var batch = db.batch();
      snap.forEach(function (doc) { batch.delete(doc.ref); });
      return batch.commit();
    }).then(function () {
      logAdminAction("ban", name, { targetUid: uid });
      renderMembersFiltered();
    }).catch(function (err) {
      console.error("Ban failed:", err);
      alert("Ban failed: " + err.message);
    });
  }

  // "Unjoin" -- removes the member's Profiles/Connect directory listing
  // (same end state as them deleting it themselves in Settings), not their
  // whole account. Silently no-ops if they never had a profile in the
  // first place (nothing to remove).
  function unjoinMember(uid, name) {
    if (!window.confirm("Remove " + name + "'s Profiles directory listing? They can create a new one anytime by re-joining.")) return;
    db.collection("profiles").doc(uid).delete().then(function () {
      logAdminAction("unjoin", name, { targetUid: uid });
      els.membersStatus.hidden = false;
      els.membersStatus.className = "admin-status";
      els.membersStatus.textContent = "Removed " + name + " from the Profiles directory.";
    }).catch(function (err) {
      console.error("Unjoin failed:", err);
      alert("Unjoin failed: " + err.message);
    });
  }

  els.membersGrid.addEventListener("click", function (e) {
    var restrictBtn = e.target.closest("[data-member-restrict]");
    if (restrictBtn) {
      var rUid = restrictBtn.getAttribute("data-member-restrict");
      setMemberRestricted(rUid, restrictBtn.getAttribute("data-name"), !msgBoardMutedSet[rUid]);
      return;
    }
    var banBtn = e.target.closest("[data-member-ban]");
    if (banBtn) {
      var bUid = banBtn.getAttribute("data-member-ban");
      setMemberBanned(bUid, banBtn.getAttribute("data-name"), !msgBoardBannedSet[bUid]);
      return;
    }
    var unjoinBtn = e.target.closest("[data-member-unjoin]");
    if (unjoinBtn) { unjoinMember(unjoinBtn.getAttribute("data-member-unjoin"), unjoinBtn.getAttribute("data-name")); return; }
    var messageBtn = e.target.closest("[data-member-message]");
    if (messageBtn) openMemberEmailModal(messageBtn.getAttribute("data-name"), messageBtn.getAttribute("data-email"));
  });

  els.membersBackfillBtn.addEventListener("click", function () {
    els.membersBackfillBtn.disabled = true;
    els.membersStatus.hidden = false;
    els.membersStatus.className = "admin-status";
    els.membersStatus.textContent = "Backfilling from Auth…";
    functionsClient.httpsCallable("backfillMembers")({}).then(function (result) {
      els.membersBackfillBtn.disabled = false;
      var written = (result.data && result.data.written) || 0;
      els.membersStatus.textContent = "Backfill complete — " + written + " account(s) synced.";
      renderMembersPage();
    }).catch(function (err) {
      console.error("Backfill failed:", err);
      els.membersBackfillBtn.disabled = false;
      els.membersStatus.textContent = "Backfill failed: " + err.message;
      els.membersStatus.className = "admin-status is-error";
    });
  });

  // ---- Message a member --------------------------------------------------
  // Queues a doc in mail/{autoId} for the Trigger Email Firebase Extension
  // to actually pick up and send -- that extension has to be installed and
  // configured with an SMTP relay separately (see firestore.rules) for
  // delivery to actually happen; this always successfully queues the doc
  // either way, it just won't be sent until that's set up.
  function openMemberEmailModal(name, email) {
    els.memberEmailForm.reset();
    els.memberEmailForm.setAttribute("data-to-email", email);
    els.memberEmailToName.textContent = name;
    els.memberEmailToAddress.textContent = email;
    els.memberEmailStatus.hidden = true;
    els.memberEmailSendBtn.disabled = false;
    els.memberEmailModal.hidden = false;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeMemberEmailModal() {
    if (els.memberEmailModal.hidden) return;
    els.memberEmailModal.hidden = true;
    unlockBodyScroll();
  }

  els.memberEmailClose.addEventListener("click", function () { history.back(); });

  els.memberEmailForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var to = els.memberEmailForm.getAttribute("data-to-email");
    var subject = els.memberEmailSubject.value.trim();
    var body = els.memberEmailBody.value.trim();
    if (!to || !subject || !body) return;
    els.memberEmailSendBtn.disabled = true;
    db.collection("mail").add({
      to: [to],
      message: { subject: subject, text: body },
      sentBy: currentUser.uid,
      sentAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      els.memberEmailStatus.hidden = false;
      els.memberEmailStatus.className = "admin-status";
      els.memberEmailStatus.textContent = "Queued. Actual delivery depends on the Trigger Email extension being installed and configured with an SMTP relay.";
      setTimeout(function () { history.back(); }, 1600);
    }).catch(function (err) {
      console.error("Queuing email failed:", err);
      els.memberEmailSendBtn.disabled = false;
      els.memberEmailStatus.hidden = false;
      els.memberEmailStatus.className = "admin-status is-error";
      els.memberEmailStatus.textContent = "Failed: " + err.message;
    });
  });

  // ---- Reports queue ------------------------------------------------------
  // Alongside the existing Google Form report link, which keeps working
  // unchanged -- reporting also drops a lightweight record here (see
  // writeReportRecord()) so there's an at-a-glance admin list without
  // leaving the site.
  function updateReportsBadge() {
    db.collection("reports").where("status", "==", "open").get().then(function (snap) {
      var n = snap.size;
      els.sidebarReportsBadge.hidden = n === 0;
      els.sidebarReportsBadge.textContent = n > 99 ? "99+" : String(n);
    }).catch(function (err) {
      console.error("Reports badge count failed:", err);
    });
  }

  function reportRowHtml(r) {
    var label = ((r.artist || "") + (r.artist && r.song ? " — " : "") + (r.song || "")).trim() || "(untitled entry)";
    return (
      '<div class="report-row">' +
      '<div class="report-info">' +
      '<div class="report-title">' + escapeHtml(label) + "</div>" +
      '<div class="report-meta">Row ' + escapeHtml(r.rowNum || "") + " &middot; Reported " + formatMemberDate(r.createdAt) + "</div>" +
      "</div>" +
      '<div class="report-actions">' +
      '<button type="button" class="admin-row-btn" data-report-edit="' + escapeHtml(r.rowNum || "") + '">Edit entry</button>' +
      '<button type="button" class="admin-row-btn" data-report-resolve="' + escapeHtml(r.id) + '">Resolve</button>' +
      "</div>" +
      "</div>"
    );
  }

  function renderReportsPage() {
    els.reportsGrid.innerHTML = '<p class="admin-empty">Loading…</p>';
    els.reportsEmpty.hidden = true;
    db.collection("reports").where("status", "==", "open").orderBy("createdAt", "desc").limit(200).get().then(function (snap) {
      var rows = snap.docs.map(function (doc) {
        var d = doc.data();
        d.id = doc.id;
        return d;
      });
      els.reportsEmpty.hidden = !!rows.length;
      els.reportsGrid.innerHTML = rows.map(reportRowHtml).join("");
      updateReportsBadge();
    }).catch(function (err) {
      console.error("Loading reports failed:", err);
      els.reportsGrid.innerHTML = '<p class="admin-empty">Couldn’t load: ' + escapeHtml(err.message) + "</p>";
    });
  }

  els.reportsGrid.addEventListener("click", function (e) {
    var editBtn = e.target.closest("[data-report-edit]");
    if (editBtn) {
      var rowNum = editBtn.getAttribute("data-report-edit");
      if (rowNum) openAdminEditForRow(rowNum);
      return;
    }
    var resolveBtn = e.target.closest("[data-report-resolve]");
    if (resolveBtn) {
      var reportId = resolveBtn.getAttribute("data-report-resolve");
      db.collection("reports").doc(reportId).update({ status: "resolved" }).then(function () {
        renderReportsPage();
      }).catch(function (err) {
        console.error("Resolving report failed:", err);
        alert("Couldn't resolve that report: " + err.message);
      });
    }
  });

  // ---- Activity log ---------------------------------------------------
  // Read-only trail of who did what -- written by logAdminAction() (and
  // news.html's local logBlogAdminAction()) at every restrict/ban/unjoin/
  // delete site. Nothing here is actionable, just a record.
  function activityLogRowHtml(a) {
    var actionLabels = {
      restrict: "Restricted", unrestrict: "Unrestricted", ban: "Banned", unban: "Unbanned",
      unjoin: "Unjoined", "delete-video": "Deleted entry", "delete-comment": "Deleted comment"
    };
    var label = actionLabels[a.action] || a.action;
    return (
      '<div class="activity-log-row">' +
      '<div class="activity-log-info">' +
      '<div class="activity-log-action">' + escapeHtml(label) + " — " + escapeHtml(a.targetLabel || "") + "</div>" +
      '<div class="activity-log-meta">' + escapeHtml(a.actorName || "") + " &middot; " + formatMemberDate(a.createdAt) + "</div>" +
      "</div>" +
      "</div>"
    );
  }

  function renderActivityLogPage() {
    els.activityLogGrid.innerHTML = '<p class="admin-empty">Loading…</p>';
    els.activityLogEmpty.hidden = true;
    db.collection("adminActions").orderBy("createdAt", "desc").limit(200).get().then(function (snap) {
      var rows = snap.docs.map(function (doc) { return doc.data(); });
      els.activityLogEmpty.hidden = !!rows.length;
      els.activityLogGrid.innerHTML = rows.map(activityLogRowHtml).join("");
    }).catch(function (err) {
      console.error("Loading activity log failed:", err);
      els.activityLogGrid.innerHTML = '<p class="admin-empty">Couldn’t load: ' + escapeHtml(err.message) + "</p>";
    });
  }

  // ---- Bulk import/upsert ---------------------------------------------
  // Header-row-driven paste: columns are matched by name (via the same
  // `get()`/`readGenres()`/`fixReleaseDate()` helpers cleanRows() uses for
  // the CSV), not position, so pasting a spreadsheet range with columns in
  // whatever order they happen to be in just works -- no more manual
  // cut-and-paste-shifted-by-N-columns to realign fields.

  var BULK_BATCH_SIZE = 500;

  // Header matching is case-insensitive and alias-aware -- the master sheet
  // and the "Submissions" intake sheet spell some columns differently
  // ("YouTube Link" vs "Youtube Link", "Year" vs "Year of release", "DP" vs
  // "Director of Photography"), which is exactly the kind of mismatch that
  // used to force manual cut-and-paste column realignment. Any of these
  // spellings works regardless of which sheet you're pasting from.
  var BULK_FIELD_ALIASES = {
    rowNum: ["row #", "row#", "row number"],
    artist: ["artist"],
    song: ["song title", "song"],
    director: ["director", "director (last name, first name)"],
    // Guessing at the exact header the Submissions-intake Google Apps
    // Script writes for the submit form's "Your email" field, since that
    // script lives outside this repo -- covers the likely spellings, but
    // verify against the actual sheet header on the next real bulk import
    // and add the real one here if it doesn't match any of these.
    submitterEmail: ["email", "email address", "your email", "submitter email"],
    category: ["category"],
    youtube: ["youtube link", "youtube", "youtube link (optional but recommended)"],
    vimeo: ["vimeo link", "vimeo"],
    mvg: ["mvg link", "mvg"],
    year: ["year", "year of release"],
    releaseDate: ["release date", "release date (optional)"],
    studio: ["studio"],
    producer: ["producer"],
    dp: ["dp", "director of photography"],
    editor: ["editor"],
    choreographer: ["choreographer"],
    country: ["country"],
    description: ["description", "description (public)"],
    flavorTextOverride: ["fto", "flavor text override", "flavor text", "flavor override"],
    feature: ["feature"],
    spotlight: ["spotlight"],
    sponsored: ["sponsored"]
  };
  var BULK_GENRE_SPLIT_ALIASES = ["genre 1", "genre 2", "genre 3"];
  var BULK_GENRE_LEGACY_ALIASES = ["genre"];

  // Normalizes a PapaParse-parsed row's keys (trim + lowercase) once, so
  // every alias lookup below is a simple case-insensitive map read instead
  // of a repeated case-sensitive scan.
  function normalizeBulkRow(raw) {
    var norm = {};
    Object.keys(raw).forEach(function (k) {
      norm[k.trim().toLowerCase()] = raw[k];
    });
    return norm;
  }

  function pickAlias(normRow, aliases) {
    for (var i = 0; i < aliases.length; i++) {
      var v = normRow[aliases[i]];
      if (v != null && String(v).trim() !== "") return String(v).trim();
    }
    return "";
  }

  function readBulkGenres(normRow) {
    var out = [];
    BULK_GENRE_SPLIT_ALIASES.forEach(function (alias) {
      var v = normRow[alias];
      if (v != null && String(v).trim() !== "") out.push(String(v).trim());
    });
    if (!out.length) {
      var legacy = pickAlias(normRow, BULK_GENRE_LEGACY_ALIASES);
      if (legacy) out = legacy.split(";").map(function (s) { return s.trim(); }).filter(Boolean);
    }
    var seen = {};
    return out.filter(function (g) { if (seen[g]) return false; seen[g] = true; return true; });
  }

  function showAdminBulk() {
    els.adminLandingView.hidden = true;
    els.adminForm.hidden = true;
    els.adminBulkView.hidden = false;
    els.adminBulkTextarea.value = "";
    els.adminBulkBackdoorCheckbox.checked = false;
    els.adminBulkStatus.hidden = true;
    els.adminBulkPreview.innerHTML = "";
    els.adminBulkCommitRow.hidden = true;
    state.adminBulkParsed = [];
  }

  function isTruthyFlagText(raw) {
    return /^(true|yes|y|1|x)$/i.test(String(raw || "").trim());
  }

  function buildBulkDoc(norm, rowNum, isNew, existing, forceBackdoor) {
    var feature = isTruthyFlagText(pickAlias(norm, BULK_FIELD_ALIASES.feature));
    var spotlight = isTruthyFlagText(pickAlias(norm, BULK_FIELD_ALIASES.spotlight));
    var sponsored = isTruthyFlagText(pickAlias(norm, BULK_FIELD_ALIASES.sponsored));
    var wasFeature = existing ? !!existing.feature : false;
    var wasSpotlight = existing ? !!existing.spotlight : false;

    var doc = {
      rowNum: rowNum,
      artist: pickAlias(norm, BULK_FIELD_ALIASES.artist),
      song: pickAlias(norm, BULK_FIELD_ALIASES.song),
      director: pickAlias(norm, BULK_FIELD_ALIASES.director),
      submitterEmail: pickAlias(norm, BULK_FIELD_ALIASES.submitterEmail),
      category: pickAlias(norm, BULK_FIELD_ALIASES.category),
      youtube: pickAlias(norm, BULK_FIELD_ALIASES.youtube),
      vimeo: pickAlias(norm, BULK_FIELD_ALIASES.vimeo),
      mvg: pickAlias(norm, BULK_FIELD_ALIASES.mvg),
      year: pickAlias(norm, BULK_FIELD_ALIASES.year),
      releaseDate: fixReleaseDate(pickAlias(norm, BULK_FIELD_ALIASES.releaseDate)),
      studio: pickAlias(norm, BULK_FIELD_ALIASES.studio),
      producer: pickAlias(norm, BULK_FIELD_ALIASES.producer),
      dp: pickAlias(norm, BULK_FIELD_ALIASES.dp),
      editor: pickAlias(norm, BULK_FIELD_ALIASES.editor),
      choreographer: pickAlias(norm, BULK_FIELD_ALIASES.choreographer),
      country: pickAlias(norm, BULK_FIELD_ALIASES.country),
      genres: readBulkGenres(norm),
      description: pickAlias(norm, BULK_FIELD_ALIASES.description),
      flavorTextOverride: pickAlias(norm, BULK_FIELD_ALIASES.flavorTextOverride),
      feature: feature,
      spotlight: spotlight,
      sponsored: sponsored,
      backdoor: !!forceBackdoor,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (isNew) doc.createdAt = firebase.firestore.FieldValue.serverTimestamp();
    if (feature !== wasFeature) doc.featureAt = feature ? firebase.firestore.FieldValue.serverTimestamp() : null;
    if (spotlight !== wasSpotlight) doc.spotlightAt = spotlight ? firebase.firestore.FieldValue.serverTimestamp() : null;
    return doc;
  }

  // Async: unlike the old version, this never scans the whole `videos`
  // collection. Rows that specify an existing Row # are looked up
  // individually (one read per such row, not per the whole catalog); rows
  // with no Row # (the common case -- pasting brand-new submissions) get
  // fresh IDs from a single reserveRowNums() transaction, so a pure bulk-add
  // costs 1 read + 1 write total regardless of how many rows are pasted.
  function parseBulkImportText(text, forceBackdoor) {
    var parsed = Papa.parse(text.trim(), { header: true, delimiter: "\t", skipEmptyLines: true });
    var entries = parsed.data.map(function (raw) {
      var norm = normalizeBulkRow(raw);
      var rowNum = pickAlias(norm, BULK_FIELD_ALIASES.rowNum);
      var artist = pickAlias(norm, BULK_FIELD_ALIASES.artist);
      var song = pickAlias(norm, BULK_FIELD_ALIASES.song);
      return { norm: norm, rowNum: rowNum, valid: artist !== "" || song !== "" };
    });

    var withRowNum = entries.filter(function (e) { return e.valid && e.rowNum; });
    var withoutRowNum = entries.filter(function (e) { return e.valid && !e.rowNum; });

    var lookups = Promise.all(withRowNum.map(function (e) {
      return db.collection("videos").doc(e.rowNum).get();
    }));
    var reservation = withoutRowNum.length ? reserveRowNums(withoutRowNum.length) : Promise.resolve([]);

    return Promise.all([lookups, reservation]).then(function (results) {
      var lookupDocs = results[0];
      var reservedIds = results[1];
      var existingByRowNum = {};
      withRowNum.forEach(function (e, i) {
        existingByRowNum[e.rowNum] = lookupDocs[i].exists ? lookupDocs[i].data() : null;
      });

      var nextReserved = 0;
      var mapped = entries.map(function (e) {
        if (!e.valid) return { valid: false };
        var rowNum, existing, isNew;
        if (e.rowNum) {
          rowNum = e.rowNum;
          existing = existingByRowNum[rowNum];
          isNew = !existing;
        } else {
          rowNum = reservedIds[nextReserved++];
          existing = null;
          isNew = true;
        }
        return { rowNum: rowNum, isNew: isNew, doc: buildBulkDoc(e.norm, rowNum, isNew, existing, forceBackdoor), valid: true };
      });

      // Vimeo has no predictable thumbnail URL (unlike YouTube's
      // i.ytimg.com) -- resolve it once per row via oEmbed here, at
      // admin-preview time, rather than per-visitor. youtube wins when a
      // row somehow has both, so no fetch needed there.
      var thumbFetches = mapped.map(function (r) {
        if (!r.valid || r.doc.youtube) return null;
        var vimeoId = extractVimeoId(r.doc.vimeo);
        if (!vimeoId) return null;
        // Merge write (see adminBulkCommitBtn) -- only set the key on
        // success, so a transient oEmbed failure doesn't null out a
        // thumbnail fetched on a previous save.
        return fetchVimeoThumbnail(vimeoId).then(function (thumb) { if (thumb) r.doc.vimeoThumb = thumb; });
      }).filter(Boolean);

      return Promise.all(thumbFetches).then(function () {
        // A pasted field with a stray, unescaped " (e.g. a respondent
        // quoting a title inline -- "Song" gave me...) reads to Papa's
        // parser as an opening quote for a whole field, and it then
        // consumes everything up to the next quote-ish boundary --
        // sometimes swallowing the following pasted row(s) whole, with no
        // visible error, just fewer rows than pasted. Papa still flags
        // this internally (parsed.errors, Quotes/FieldMismatch codes) even
        // though it doesn't throw -- surface that here instead of losing
        // it, so a merged row is caught at preview time, not after commit.
        mapped.parseWarnings = parsed.errors;
        return mapped;
      });
    });
  }

  function summarizeBulkParseWarnings(errors) {
    if (!errors || !errors.length) return "";
    var rows = [];
    errors.forEach(function (e) {
      if (typeof e.row === "number" && rows.indexOf(e.row) === -1) rows.push(e.row);
    });
    rows.sort(function (a, b) { return a - b; });
    // Papa's row index is 0-based over data rows (header excluded) -- +1
    // to match "the Nth row you pasted," what an admin would actually count.
    var pasted = rows.map(function (r) { return r + 1; }).join(", ");
    return "Possible malformed quotes near pasted row" + (rows.length === 1 ? "" : "s") + " " + pasted +
      " -- a stray \" inside a field can silently merge that row into its neighbor. Check the row count above matches what you pasted, and review the preview closely before committing.";
  }

  function renderBulkPreview(rows) {
    if (!rows.length) {
      els.adminBulkPreview.innerHTML = '<p class="admin-empty">Nothing to preview -- paste some rows first.</p>';
      return;
    }
    els.adminBulkPreview.innerHTML = rows.map(function (r) {
      if (!r.valid) {
        return '<div class="admin-bulk-preview-row is-invalid"><span>(skipped -- no Artist or Song Title)</span><span class="admin-bulk-badge will-skip">Skip</span></div>';
      }
      var badge = r.isNew
        ? '<span class="admin-bulk-badge will-create">Create #' + escapeHtml(r.rowNum) + '</span>'
        : '<span class="admin-bulk-badge will-update">Update #' + escapeHtml(r.rowNum) + '</span>';
      return '<div class="admin-bulk-preview-row"><span>' + escapeHtml(r.doc.artist) + ' — ' + escapeHtml(r.doc.song) + '</span>' + badge + '</div>';
    }).join("");
  }

  els.adminGoBulkBtn.addEventListener("click", function () { state.adminReturnView = "landing"; showAdminBulk(); });
  els.adminBulkCancelBtn.addEventListener("click", returnFromAdminSubview);

  els.adminBulkPreviewBtn.addEventListener("click", function () {
    var text = els.adminBulkTextarea.value;
    if (!text.trim()) {
      els.adminBulkStatus.textContent = "Paste some rows first.";
      els.adminBulkStatus.className = "admin-status is-error";
      els.adminBulkStatus.hidden = false;
      return;
    }
    els.adminBulkPreviewBtn.disabled = true;
    els.adminBulkStatus.textContent = "Checking rows…";
    els.adminBulkStatus.className = "admin-status";
    els.adminBulkStatus.hidden = false;
    parseBulkImportText(text, els.adminBulkBackdoorCheckbox.checked).then(function (rows) {
      els.adminBulkPreviewBtn.disabled = false;
      state.adminBulkParsed = rows.filter(function (r) { return r.valid; });
      renderBulkPreview(rows);
      var validCount = state.adminBulkParsed.length;
      var warning = summarizeBulkParseWarnings(rows.parseWarnings);
      els.adminBulkStatus.textContent = validCount + " of " + rows.length + " rows ready to import." + (warning ? " ⚠ " + warning : "");
      els.adminBulkStatus.className = warning ? "admin-status is-error" : "admin-status";
      els.adminBulkCommitRow.hidden = validCount === 0;
    }).catch(function (err) {
      console.error("Bulk preview failed:", err);
      els.adminBulkPreviewBtn.disabled = false;
      els.adminBulkStatus.textContent = "Couldn't check rows: " + err.message;
      els.adminBulkStatus.className = "admin-status is-error";
    });
  });

  els.adminBulkCommitBtn.addEventListener("click", function () {
    var rows = state.adminBulkParsed;
    if (!rows.length) return;

    els.adminBulkCommitBtn.disabled = true;
    els.adminBulkStatus.textContent = "Importing " + rows.length + " rows…";
    els.adminBulkStatus.hidden = false;

    var chunks = [];
    for (var i = 0; i < rows.length; i += BULK_BATCH_SIZE) chunks.push(rows.slice(i, i + BULK_BATCH_SIZE));

    var chain = Promise.resolve();
    chunks.forEach(function (chunk) {
      chain = chain.then(function () {
        var batch = db.batch();
        chunk.forEach(function (r) { batch.set(db.collection("videos").doc(r.rowNum), r.doc, { merge: true }); });
        return batch.commit();
      });
    });

    var createdCount = rows.filter(function (r) { return r.isNew; }).length;
    var updatedCount = rows.length - createdCount;
    var anyFeature = rows.some(function (r) { return r.doc.feature; });
    var anySpotlight = rows.some(function (r) { return r.doc.spotlight; });

    chain.then(function () {
      var evictions = [];
      if (anyFeature) evictions.push(enforceCap("feature", "featureAt", 30));
      if (anySpotlight) evictions.push(enforceCap("spotlight", "spotlightAt", SPOTLIGHT_COUNT));
      return Promise.all(evictions);
    }).then(function () {
      // Auto-publish so new entries go live without a separate manual step
      // (add/edit/delete all do the same now -- see els.adminForm's submit
      // handler and deleteRowByAdmin()). The Publish button still exists as
      // a manual/retry option, e.g. if an auto-publish attempt failed.
      return publishSnapshot();
    }).then(function () {
      els.adminBulkCommitBtn.disabled = false;
      var summary = createdCount + " created, " + updatedCount + " updated, and published to the live site.";
      // Patch locally rather than re-reading -- cheap either way, and keeps
      // state.adminRows accurate if Data Health gets opened next.
      rows.forEach(function (r) { upsertAdminRowLocal(r.rowNum, r.doc); });
      if (state.adminReturnView === "list") {
        // Reached via manage-entries.html's Bulk Import link -- no in-modal
        // list to return to, send them back to that page.
        location.href = "manage-entries.html";
      } else {
        showAdminLanding();
        els.adminLandingStatus.textContent = summary;
        els.adminLandingStatus.className = "admin-status";
        els.adminLandingStatus.hidden = false;
      }
    }).catch(function (err) {
      console.error("Bulk import failed:", err);
      els.adminBulkCommitBtn.disabled = false;
      els.adminBulkStatus.textContent = "Import failed: " + err.message;
      els.adminBulkStatus.className = "admin-status is-error";
    });
  });

  function closeAdminModal() {
    if (els.adminModal.hidden) return;
    if (adminChannelScheduleTimer) { clearInterval(adminChannelScheduleTimer); adminChannelScheduleTimer = null; }
    stopAdminChannelPreview();
    els.adminModal.hidden = true;
    unlockBodyScroll();
  }

  // Missing entirely before -- every other lightbox-style modal wires its
  // own close-button/backdrop clicks (see els.settingsModal's identical
  // listener above), this one never did, so only Escape (the shared
  // keydown handler further down) ever closed it.
  els.adminModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  // ---- Vote leaderboard (admin, read-only) --------------------------------
  // Voting is open to any catalog video (not an admin-curated shortlist --
  // an earlier picks-5-per-round design was replaced with this before ever
  // going live), so there's no round to manage here anymore. Just the live
  // standings, for deciding what's actually worth featuring on Instagram.
  //
  // Deliberately NOT deployed yet -- both firestore.rules (the votes/
  // videoVotes rules) and functions/index.js (the counter-maintaining Cloud
  // Function) need a manual `firebase deploy` before any of this actually
  // works against the live project. See the CHANGELOG entry for the exact
  // commands.
  var adminVoteLeaderboardUnsub = null;

  function renderAdminVoteLeaderboard(rows) {
    if (!rows.length) {
      els.adminVoteRoundHistory.innerHTML = '<p class="admin-empty">No votes yet.</p>';
      return;
    }
    els.adminVoteRoundHistory.innerHTML = rows.map(function (v, i) {
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">#' + (i + 1) + " -- " + escapeHtml(v.artist) + " — " + escapeHtml(v.song) + "</div>" +
            '<div class="admin-row-sub">' + (v.count || 0) + " vote" + ((v.count || 0) === 1 ? "" : "s") + "</div>" +
            voterLineHtml("Top voter", v.topVoter) +
            voterLineHtml("Latest vote", v.latestVoter) +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn admin-row-btn-danger" data-reset-votes="' + escapeHtml(v.id) + '"' + (!v.count ? " disabled" : "") + '>Reset to 0</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  // Display-only mirror of functions/index.js's RETIREMENT_TOP_N/
  // RETIREMENT_DAYS -- if those constants are ever tuned once real
  // traffic data justifies it (see VOTE_RETIREMENT_PLAN.md), update both
  // places together.
  var ADMIN_RETIREMENT_TOP_N = 5;
  var ADMIN_RETIREMENT_DAYS = 14;
  var adminHallOfFameUnsub = null;

  function renderAdminHallOfFame(rows) {
    if (!rows.length) {
      els.adminHallOfFameList.innerHTML = '<p class="admin-empty">Nothing retired yet.</p>';
      return;
    }
    els.adminHallOfFameList.innerHTML = rows.map(function (v) {
      return (
        '<div class="admin-row">' +
          '<div class="admin-row-main">' +
            '<div class="admin-row-title">' + escapeHtml(v.artist) + " — " + escapeHtml(v.song) + "</div>" +
            '<div class="admin-row-sub">Retired at ' + (v.finalCount || 0) + " vote" + ((v.finalCount || 0) === 1 ? "" : "s") + "</div>" +
            voterLineHtml("Top voter", v.topVoter) +
          "</div>" +
          '<div class="admin-row-actions">' +
            '<button type="button" class="admin-row-btn" data-unretire-video="' + escapeHtml(v.id) + '">Un-retire</button>' +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  function goAdminVoteRounds() {
    state.adminReturnView = "landing";
    showAdminVoteRoundsView();
    els.adminVoteRoundsStatus.textContent = "Loading…";
    els.adminVoteRoundsStatus.className = "admin-status";
    els.adminVoteRoundsStatus.hidden = false;
    els.adminRetirementTopN.textContent = ADMIN_RETIREMENT_TOP_N;
    els.adminRetirementDays.textContent = ADMIN_RETIREMENT_DAYS;
    els.adminRetirementStatus.hidden = true;
    if (adminVoteLeaderboardUnsub) adminVoteLeaderboardUnsub();
    adminVoteLeaderboardUnsub = db.collection("videoVotes").orderBy("count", "desc").limit(25)
      .onSnapshot(function (snap) {
        els.adminVoteRoundsStatus.hidden = true;
        renderAdminVoteLeaderboard(snap.docs.map(function (doc) { return Object.assign({ id: doc.id }, doc.data()); }));
      }, function (err) {
        console.error("Vote leaderboard load failed:", err);
        els.adminVoteRoundsStatus.textContent = "Couldn't load: " + err.message + " -- has firestore.rules been deployed with the votes/videoVotes rules yet?";
        els.adminVoteRoundsStatus.className = "admin-status is-error";
      });
    if (adminHallOfFameUnsub) adminHallOfFameUnsub();
    adminHallOfFameUnsub = db.collection("voteHallOfFame").orderBy("retiredAt", "desc")
      .onSnapshot(function (snap) {
        renderAdminHallOfFame(snap.docs.map(function (doc) { return Object.assign({ id: doc.id }, doc.data()); }));
      }, function (err) {
        console.error("Hall of Fame load failed:", err);
      });
  }

  els.adminGoVoteRoundsBtn.addEventListener("click", goAdminVoteRounds);
  els.adminVoteRoundsBackBtn.addEventListener("click", function () {
    if (adminVoteLeaderboardUnsub) { adminVoteLeaderboardUnsub(); adminVoteLeaderboardUnsub = null; }
    if (adminHallOfFameUnsub) { adminHallOfFameUnsub(); adminHallOfFameUnsub = null; }
    showAdminLanding();
  });

  // Manually fires the dormant checkVoteRetirements Function (see its
  // comment in functions/index.js) -- nothing runs on a schedule yet, so
  // this button is the only way anything here ever changes while it's
  // still being tested.
  els.adminRunRetirementCheckBtn.addEventListener("click", function () {
    els.adminRunRetirementCheckBtn.disabled = true;
    els.adminRetirementStatus.hidden = true;
    functionsClient.httpsCallable("checkVoteRetirements")({}).then(function (result) {
      var data = result.data || {};
      var retired = data.retiredNow || [];
      els.adminRetirementStatus.textContent = "Checked " + (data.checked || 0) + " video(s); " +
        (retired.length ? retired.length + " newly retired." : "none newly retired.");
      els.adminRetirementStatus.className = "admin-status";
      els.adminRetirementStatus.hidden = false;
    }).catch(function (err) {
      console.error("Retirement check failed:", err);
      els.adminRetirementStatus.textContent = "Couldn't run retirement check: " + err.message;
      els.adminRetirementStatus.className = "admin-status is-error";
      els.adminRetirementStatus.hidden = false;
    }).finally(function () {
      els.adminRunRetirementCheckBtn.disabled = false;
    });
  });

  els.adminHallOfFameList.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-unretire-video]");
    if (!btn) return;
    var rowNum = btn.getAttribute("data-unretire-video");
    if (!window.confirm("Un-retire this video? It becomes eligible for the leaderboard and future retirement checks again.")) return;
    btn.disabled = true;
    functionsClient.httpsCallable("unretireVideo")({ rowNum: rowNum }).catch(function (err) {
      console.error("Un-retiring failed:", err);
      els.adminRetirementStatus.textContent = "Couldn't un-retire: " + err.message;
      els.adminRetirementStatus.className = "admin-status is-error";
      els.adminRetirementStatus.hidden = false;
      btn.disabled = false;
    });
  });

  // Calls the resetVideoVotes Cloud Function (functions/index.js) --
  // zeroes count/topVoter/latestVoter AND clears every recorded voter
  // tally for this video, not just the visible number (see that
  // Function's comment for why the tallies matter too). The live
  // onSnapshot above picks up the reset automatically once it lands, no
  // manual re-render needed here.
  els.adminVoteRoundHistory.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-reset-votes]");
    if (!btn) return;
    var rowNum = btn.getAttribute("data-reset-votes");
    var title = btn.closest(".admin-row").querySelector(".admin-row-title").textContent;
    if (!window.confirm(
      "Reset votes for \"" + title + "\" back to 0?\n\n" +
      "This clears the vote count, top voter, and latest voter for this video, " +
      "and cannot be undone. Past individual votes stay recorded internally " +
      "but no longer count toward anything."
    )) return;
    btn.disabled = true;
    functionsClient.httpsCallable("resetVideoVotes")({ rowNum: rowNum }).catch(function (err) {
      console.error("Resetting votes failed:", err);
      els.adminVoteRoundsStatus.textContent = "Couldn't reset votes: " + err.message;
      els.adminVoteRoundsStatus.className = "admin-status is-error";
      els.adminVoteRoundsStatus.hidden = false;
      btn.disabled = false;
    });
  });

  // Calls the resetAllVotes Cloud Function (functions/index.js) -- same
  // operation as the per-video "Reset to 0" button above, applied to
  // every video at once. The live leaderboard listener above picks up
  // the reset automatically; the homepage's own Viewer's Choice section
  // hides itself once every count is back to 0 (see renderViewersChoice).
  els.adminResetAllVotesBtn.addEventListener("click", function () {
    if (!window.confirm(
      "Reset ALL votes site-wide back to 0?\n\n" +
      "This clears the vote count, top voter, and latest voter for EVERY " +
      "video, and cannot be undone. Past individual votes stay recorded " +
      "internally but no longer count toward anything. Viewer's Choice " +
      "will disappear from the homepage until new votes come in."
    )) return;
    els.adminResetAllVotesBtn.disabled = true;
    functionsClient.httpsCallable("resetAllVotes")({}).then(function (result) {
      var data = result.data || {};
      els.adminVoteRoundsStatus.textContent = "Reset " + (data.videosReset || 0) + " video(s), cleared " + (data.talliesDeleted || 0) + " voter tally record(s).";
      els.adminVoteRoundsStatus.className = "admin-status";
      els.adminVoteRoundsStatus.hidden = false;
    }).catch(function (err) {
      console.error("Resetting all votes failed:", err);
      els.adminVoteRoundsStatus.textContent = "Couldn't reset all votes: " + err.message;
      els.adminVoteRoundsStatus.className = "admin-status is-error";
      els.adminVoteRoundsStatus.hidden = false;
    }).finally(function () {
      els.adminResetAllVotesBtn.disabled = false;
    });
  });

  // ---- Social Graphics: auto-generated 1080x1350 Instagram-ready images --
  // Pure client-side canvas rendering, no backend -- same black/purple
  // gradient as land.html's title card, redrawn with canvas gradients
  // since CSS radial-gradient() has no canvas equivalent. Thumbnails are
  // drawn cross-origin via crossOrigin="anonymous"; verified in-browser
  // that both i.ytimg.com and i.vimeocdn.com send the CORS headers needed
  // for canvas export (no server-side proxy required). A thumbnail that
  // fails to load for any reason is skipped with a plain placeholder block
  // instead of failing the whole graphic.
  var GRAPHIC_W = 1080;
  var GRAPHIC_H = 1350;
  var currentGraphicBlobUrl = null;

  function loadImageCrossOrigin(url) {
    return new Promise(function (resolve) {
      if (!url) { resolve(null); return; }
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () { resolve(img); };
      img.onerror = function () { resolve(null); };
      img.src = url;
    });
  }

  // Canvas silently falls back to a default font if asked to draw text
  // before a webfont has actually finished loading/parsing -- this is the
  // guard against that (Archivo Black is already loaded site-wide via the
  // Google Fonts <link> in index.html, just not guaranteed ready yet).
  function ensureGraphicFontsReady() {
    return Promise.all([
      document.fonts.load('900 62px "Archivo Black"'),
      document.fonts.load('900 22px "Archivo Black"')
    ]).then(function () { return document.fonts.ready; }).catch(function () {});
  }

  function drawGraphicBackground(ctx) {
    ctx.fillStyle = "#0d0b12";
    ctx.fillRect(0, 0, GRAPHIC_W, GRAPHIC_H);

    function ellipticalGlow(cx, cy, rx, ry, color) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(rx, ry);
      var g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      g.addColorStop(0, color);
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    }

    // Same two glows/values as .welcome-gate's background in styles.css.
    ellipticalGlow(GRAPHIC_W * 0.85, GRAPHIC_H * 0.95, GRAPHIC_W * 0.7, GRAPHIC_H * 0.6, "rgba(74, 13, 143, 0.5)");
    ellipticalGlow(GRAPHIC_W * 0.5, GRAPHIC_H * 0.08, GRAPHIC_W * 0.9, GRAPHIC_H * 0.7, "rgba(168, 85, 247, 0.35)");
  }

  function drawGraphicHeader(ctx, title, subtitle) {
    ctx.textAlign = "center";
    ctx.fillStyle = "#f5e300";
    ctx.font = '900 62px "Archivo Black", sans-serif';
    ctx.shadowColor = "rgba(245, 227, 0, 0.35)";
    ctx.shadowBlur = 30;
    ctx.fillText(title, GRAPHIC_W / 2, 130);
    ctx.shadowBlur = 0;
    if (subtitle) {
      ctx.fillStyle = "#d8d3e0";
      ctx.font = "28px -apple-system, sans-serif";
      ctx.fillText(subtitle, GRAPHIC_W / 2, 172);
    }
  }

  function drawGraphicFooter(ctx, text) {
    ctx.textAlign = "center";
    ctx.fillStyle = "#6f6a7c";
    ctx.font = "24px -apple-system, sans-serif";
    ctx.fillText(text || "themusicvideoguy.com", GRAPHIC_W / 2, GRAPHIC_H - 36);
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawThumbOrPlaceholder(ctx, img, x, y, w, h) {
    roundRectPath(ctx, x, y, w, h, 10);
    ctx.save();
    ctx.clip();
    if (img) {
      // Cover-fit crop, same idea as CSS object-fit:cover.
      var srcRatio = img.width / img.height;
      var dstRatio = w / h;
      var sx, sy, sw, sh;
      if (srcRatio > dstRatio) {
        sh = img.height;
        sw = sh * dstRatio;
        sx = (img.width - sw) / 2;
        sy = 0;
      } else {
        sw = img.width;
        sh = sw / dstRatio;
        sx = 0;
        sy = (img.height - sh) / 2;
      }
      ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
    } else {
      ctx.fillStyle = "#1b1b1e";
      ctx.fillRect(x, y, w, h);
    }
    ctx.restore();
  }

  function truncateToWidth(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    var truncated = text;
    while (truncated.length > 1 && ctx.measureText(truncated + "…").width > maxWidth) {
      truncated = truncated.slice(0, -1);
    }
    return truncated + "…";
  }

  // Same asset as .welcome-gate-logo (icons/icon-512.png) -- same-origin,
  // so unlike the thumbnail CDNs this one never needed a CORS check.
  // Cached across calls (module-level) rather than reloading it for every
  // single graphic generated in a session.
  var mvgLogoImagePromise = null;
  function loadMvgLogoImage() {
    if (!mvgLogoImagePromise) mvgLogoImagePromise = loadImageCrossOrigin("icons/icon-512.png");
    return mvgLogoImagePromise;
  }

  // Trading card country flag -- an actual small flag image rather than the
  // Unicode Regional Indicator Symbol pair (a "flag emoji"): Windows'
  // default emoji font doesn't include flags at all (a longstanding,
  // deliberate omission), so those render as plain two-letter text ("PH")
  // instead of a flag on the most common desktop OS, canvas or not. flagcdn
  // is a free, CORS-enabled flag image CDN; h80 (fixed 80px height, aspect
  // ratio preserved per-country) gets fetched once per country code and
  // reused for every card, cached module-level same as the MVG logo above.
  var countryFlagImageCache = {};
  function loadCountryFlagImage(isoCode) {
    if (!isoCode) return Promise.resolve(null);
    var key = isoCode.toLowerCase();
    if (!countryFlagImageCache[key]) {
      countryFlagImageCache[key] = loadImageCrossOrigin("https://flagcdn.com/h80/" + key + ".png");
    }
    return countryFlagImageCache[key];
  }

  // Small watermark, lower-right corner, on every graphic.
  function drawGraphicLogo(ctx, img) {
    if (!img) return;
    var r = 42;
    var cx = GRAPHIC_W - 66;
    var cy = GRAPHIC_H - 66;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(img, cx - r, cy - r, r * 2, r * 2);
    ctx.restore();
  }

  // Vertical countdown list -- used for both Top 5 This Week and Maui's
  // Picks, which only differ in title/data source. #1 gets the biggest
  // thumbnail and yellow text, shrinking progressively down to #5 (only
  // meaningful with exactly 5 items, which is what both callers pass --
  // with any other count it still degenerates sanely, just without much
  // of a size gradient).
  var LIST_GRAPHIC_ROW_WEIGHTS = [1.8, 1.4, 1.1, 0.9, 0.7];

  function renderListGraphic(title, subtitle, items, footerText) {
    return ensureGraphicFontsReady().then(function () {
      return Promise.all([
        Promise.all(items.map(function (it) { return loadImageCrossOrigin(it.thumb); })),
        loadMvgLogoImage()
      ]);
    }).then(function (results) {
      var images = results[0];
      var logoImg = results[1];
      var canvas = document.createElement("canvas");
      canvas.width = GRAPHIC_W;
      canvas.height = GRAPHIC_H;
      var ctx = canvas.getContext("2d");
      drawGraphicBackground(ctx);
      drawGraphicHeader(ctx, title, subtitle);

      var top = 230;
      var bottom = GRAPHIC_H - 90;
      var rowGap = 20;
      var contentH = bottom - top - rowGap * (items.length - 1);
      var weights = items.map(function (it, i) { return LIST_GRAPHIC_ROW_WEIGHTS[i] || 0.7; });
      var weightSum = weights.reduce(function (a, b) { return a + b; }, 0);
      var leftMargin = 70;

      var y = top;
      items.forEach(function (it, i) {
        var isTop = i === 0;
        var rowH = contentH * weights[i] / weightSum;
        var thumbW = rowH * 16 / 9;
        var textX = leftMargin + thumbW + 28;
        var textMaxWidth = GRAPHIC_W - textX - 60;

        drawThumbOrPlaceholder(ctx, images[i], leftMargin, y, thumbW, rowH);

        var badgeR = isTop ? 28 : 22;
        ctx.beginPath();
        ctx.arc(leftMargin + badgeR + 2, y + badgeR + 2, badgeR, 0, Math.PI * 2);
        ctx.fillStyle = "#a855f7";
        ctx.fill();
        ctx.fillStyle = "#fff";
        ctx.textAlign = "center";
        ctx.font = '900 ' + (isTop ? 28 : 22) + 'px "Archivo Black", sans-serif';
        ctx.fillText(String(i + 1), leftMargin + badgeR + 2, y + badgeR + (isTop ? 10 : 9));

        ctx.textAlign = "left";
        ctx.fillStyle = isTop ? "#f5e300" : "#f1f0f3";
        ctx.font = (isTop ? "700 38px" : "600 30px") + " -apple-system, sans-serif";
        var line1 = it.artist + " — " + it.song;
        var textY = isTop ? y + 46 : y + rowH / 2 - 4;
        ctx.fillText(truncateToWidth(ctx, line1, textMaxWidth), textX, textY);

        var detailY = isTop ? textY + 38 : y + rowH / 2 + 28;
        if (it.detail) {
          ctx.fillStyle = "#a5a5ad";
          ctx.font = "22px -apple-system, sans-serif";
          ctx.fillText(truncateToWidth(ctx, it.detail, textMaxWidth), textX, detailY);
          detailY += 30;
        }
        if (isTop && it.topVoterName) {
          ctx.fillStyle = "#c9a6fa";
          ctx.font = "600 22px -apple-system, sans-serif";
          ctx.fillText(truncateToWidth(ctx, "Top voter: " + it.topVoterName, textMaxWidth), textX, detailY);
        }

        y += rowH + rowGap;
      });

      drawGraphicLogo(ctx, logoImg);
      drawGraphicFooter(ctx, footerText);
      return canvas;
    });
  }

  // 2-column grid -- used for 10 Latest Submissions.
  function renderGridGraphic(title, subtitle, items) {
    return ensureGraphicFontsReady().then(function () {
      return Promise.all([
        Promise.all(items.map(function (it) { return loadImageCrossOrigin(it.thumb); })),
        loadMvgLogoImage()
      ]);
    }).then(function (results) {
      var images = results[0];
      var logoImg = results[1];
      var canvas = document.createElement("canvas");
      canvas.width = GRAPHIC_W;
      canvas.height = GRAPHIC_H;
      var ctx = canvas.getContext("2d");
      drawGraphicBackground(ctx);
      drawGraphicHeader(ctx, title, subtitle);

      var cols = 2;
      var rows = Math.ceil(items.length / cols);
      var top = 220;
      var bottom = GRAPHIC_H - 80;
      var sideMargin = 60;
      var colGap = 24;
      var rowGap = 20;
      var colW = (GRAPHIC_W - sideMargin * 2 - colGap * (cols - 1)) / cols;
      var rowH = (bottom - top - rowGap * (rows - 1)) / rows;
      var thumbH = rowH - 46;

      items.forEach(function (it, i) {
        var col = i % cols;
        var row = Math.floor(i / cols);
        var x = sideMargin + col * (colW + colGap);
        var y = top + row * (rowH + rowGap);

        drawThumbOrPlaceholder(ctx, images[i], x, y, colW, thumbH);

        ctx.textAlign = "left";
        ctx.fillStyle = "#f1f0f3";
        ctx.font = "600 21px -apple-system, sans-serif";
        var label = it.artist + " — " + it.song;
        ctx.fillText(truncateToWidth(ctx, label, colW), x, y + thumbH + 28);
      });

      drawGraphicLogo(ctx, logoImg);
      drawGraphicFooter(ctx);
      return canvas;
    });
  }

  function getGraphicItemsFromRows(rows) {
    return rows.map(function (r) {
      return {
        artist: r.artist || "",
        song: r.song || "",
        thumb: getRowThumbUrl(r) || "",
        detail: r.director ? "Dir. " + r.director : ""
      };
    });
  }

  function fetchTopVotedGraphicItems() {
    return db.collection("videoVotes").orderBy("count", "desc").limit(5).get().then(function (snap) {
      return snap.docs.map(function (doc) {
        var d = doc.data();
        var count = d.count || 0;
        return {
          artist: d.artist || "",
          song: d.song || "",
          thumb: d.thumb || "",
          detail: count + " vote" + (count === 1 ? "" : "s"),
          topVoterName: d.topVoter ? d.topVoter.displayName : null
        };
      });
    });
  }

  function getMauisPicksGraphicItems() {
    var picks = state.rows
      .filter(function (r) { return r.spotlight; })
      .sort(function (a, b) { return parseInt(b.rowNum, 10) - parseInt(a.rowNum, 10); })
      .slice(0, SPOTLIGHT_COUNT);
    return getGraphicItemsFromRows(picks);
  }

  function getLatestGraphicItems() {
    return getGraphicItemsFromRows(latestPool.slice(0, 10));
  }

  function showGraphicCanvas(canvas, filename) {
    if (currentGraphicBlobUrl) { URL.revokeObjectURL(currentGraphicBlobUrl); currentGraphicBlobUrl = null; }
    canvas.toBlob(function (blob) {
      currentGraphicBlobUrl = URL.createObjectURL(blob);
      els.adminGraphicsPreviewImg.src = currentGraphicBlobUrl;
      els.adminGraphicsDownloadBtn.href = currentGraphicBlobUrl;
      els.adminGraphicsDownloadBtn.setAttribute("download", filename);
      els.adminGraphicsPreview.hidden = false;
    }, "image/png");
  }

  function runGraphicGeneration(promiseFactory, filename) {
    var buttons = [els.adminGraphicTopVotedBtn, els.adminGraphicLatestBtn, els.adminGraphicMauisPicksBtn];
    buttons.forEach(function (b) { b.disabled = true; });
    els.adminGraphicsPreview.hidden = true;
    els.adminGraphicsStatus.textContent = "Generating…";
    els.adminGraphicsStatus.className = "admin-status";
    els.adminGraphicsStatus.hidden = false;
    promiseFactory().then(function (canvas) {
      showGraphicCanvas(canvas, filename);
      els.adminGraphicsStatus.hidden = true;
    }).catch(function (err) {
      console.error("Graphic generation failed:", err);
      els.adminGraphicsStatus.textContent = "Couldn't generate: " + err.message;
      els.adminGraphicsStatus.className = "admin-status is-error";
    }).finally(function () {
      buttons.forEach(function (b) { b.disabled = false; });
    });
  }

  els.adminGoGraphicsBtn.addEventListener("click", function () {
    state.adminReturnView = "landing";
    showAdminGraphicsView();
    els.adminGraphicsPreview.hidden = true;
    els.adminGraphicsStatus.hidden = true;
  });

  els.adminGraphicsBackBtn.addEventListener("click", showAdminLanding);

  els.adminGraphicTopVotedBtn.addEventListener("click", function () {
    runGraphicGeneration(function () {
      return fetchTopVotedGraphicItems().then(function (items) {
        if (!items.length) return Promise.reject(new Error("No votes yet."));
        return renderListGraphic("TOP 5 THIS WEEK", "Viewer's Choice", items, "Vote! Visit themusicvideoguy.com (link in bio!)");
      });
    }, "top-5-this-week.png");
  });

  els.adminGraphicLatestBtn.addEventListener("click", function () {
    runGraphicGeneration(function () {
      var items = getLatestGraphicItems();
      if (!items.length) return Promise.reject(new Error("No submissions loaded yet."));
      return renderGridGraphic("LATEST SUBMISSIONS", "10 fresh adds to the library", items);
    }, "latest-submissions.png");
  });

  els.adminGraphicMauisPicksBtn.addEventListener("click", function () {
    runGraphicGeneration(function () {
      var items = getMauisPicksGraphicItems();
      if (!items.length) return Promise.reject(new Error("No Maui's Picks set yet."));
      return renderListGraphic("MAUI'S PICKS", "This week's picks", items);
    }, "maui-picks.png");
  });

  // ---- Trading cards -------------------------------------------------------
  // Downloadable MTG/Top-Trumps-style card per video, from the lightbox's
  // "Download card" button. Pure client-side canvas, same approach as the
  // Social Graphics section above -- reuses its loadImageCrossOrigin(),
  // roundRectPath(), drawThumbOrPlaceholder(), truncateToWidth(), and
  // loadMvgLogoImage() rather than duplicating them. Purely detail-based
  // (title, artist, director, category/year, genre tags, description) --
  // no invented stats or pretend game mechanics, per the reference brief.
  // 4:5 -- Instagram's minimum portrait ratio (anything narrower, like the
  // original 5:7 MTG-card ratio, falls outside what a feed post allows and
  // gets auto-cropped). CARD_SCALE keeps every hand-tuned pixel constant
  // below proportional to the original 750px-wide design instead of having
  // them go relatively thinner/smaller on the wider canvas.
  var CARD_W = 1080;
  var CARD_H = 1350;
  var CARD_SCALE = CARD_W / 750;
  function cardPx(v) { return Math.round(v * CARD_SCALE); }
  var CARD_BORDER = cardPx(28);

  // A genre string always maps to the same color (deterministic hash into
  // a fixed palette) rather than a hand-maintained genre->color table --
  // genres are free-text and admin-extensible (see buildGenreOptions()),
  // so a fixed mapping would need constant upkeep and silently miss new
  // ones. Two genres split the border diagonally, MTG-multicolor-style;
  // one genre (or none) is a solid border.
  var CARD_GENRE_PALETTE = ["#3B6D11", "#0F6E56", "#185FA5", "#534AB7", "#993556", "#993C1D", "#854F0B", "#A32D2D"];
  var CARD_GENRE_FALLBACK = "#5F5E5A";

  function genreCardColor(genre) {
    if (!genre) return CARD_GENRE_FALLBACK;
    var hash = 0;
    for (var i = 0; i < genre.length; i++) hash = (hash * 31 + genre.charCodeAt(i)) >>> 0;
    return CARD_GENRE_PALETTE[hash % CARD_GENRE_PALETTE.length];
  }

  // Scales each RGB channel down for a beveled-trim stroke color -- a
  // darker shade of the element's own fill rather than one fixed border
  // color for everything.
  function darkenColor(hex, factor) {
    var n = parseInt(hex.slice(1), 16);
    var r = Math.round(((n >> 16) & 255) * factor);
    var g = Math.round(((n >> 8) & 255) * factor);
    var b = Math.round((n & 255) * factor);
    return "rgb(" + r + "," + g + "," + b + ")";
  }

  // YouTube's predictable thumbnail URLs come in several fixed sizes;
  // getRowThumbUrl() (used for small in-list thumbnails everywhere else on
  // the site) deliberately requests the modest mqdefault (320x180) since
  // that's plenty for a small card -- upscaled to the trading card's much
  // larger art box, it reads as pixelated. maxresdefault (1280x720) isn't
  // guaranteed to exist for every video (older/smaller uploads often lack
  // it), so this tries that first and falls back to hqdefault (480x360,
  // always present) -- but a video without a real maxresdefault doesn't
  // 404, it silently returns a 120x90 gray placeholder with a 200 OK, which
  // loads "successfully" and would otherwise never trigger the fallback.
  // Checking the loaded width catches that placeholder and falls through
  // to hqdefault anyway instead of stretching a tiny gray square across
  // the whole art box.
  // Vimeo has no equivalent size ladder -- row.vimeoThumb (fetched once via
  // oEmbed at save time, see fetchVimeoThumbnail()) is already the best
  // available and is used as-is.
  function loadRowThumbForCard(row) {
    var ref = getRowVideoRef(row);
    if (!ref) return Promise.resolve(null);
    if (ref.provider !== "youtube") return loadImageCrossOrigin(row.vimeoThumb || null);
    return loadImageCrossOrigin("https://i.ytimg.com/vi/" + ref.id + "/maxresdefault.jpg").then(function (img) {
      return (img && img.naturalWidth > 120) ? img : loadImageCrossOrigin("https://i.ytimg.com/vi/" + ref.id + "/hqdefault.jpg");
    });
  }

  // Greedy word-wrap -- canvas has no native text wrapping. When the text
  // doesn't fit in maxLines, prefers cutting at the last complete sentence
  // within what would be shown (reads as a finished thought) over a hard
  // mid-sentence ellipsis -- only falls back to the ellipsis cut if no
  // sentence break falls in a reasonable range (at least half the shown
  // text kept).
  function wrapCanvasLines(ctx, text, maxWidth, maxLines) {
    function wrapAll(t) {
      var words = t.split(/\s+/);
      var lines = [];
      var line = "";
      for (var i = 0; i < words.length; i++) {
        var test = line ? line + " " + words[i] : words[i];
        if (line && ctx.measureText(test).width > maxWidth) {
          lines.push(line);
          line = words[i];
        } else {
          line = test;
        }
      }
      if (line) lines.push(line);
      return lines;
    }

    var allLines = wrapAll(text);
    if (allLines.length <= maxLines) return allLines;

    var shown = allLines.slice(0, maxLines).join(" ");
    var lastBreak = -1;
    var re = /[.!?](?=\s|$)/g;
    var m;
    while ((m = re.exec(shown))) lastBreak = m.index;
    if (lastBreak >= shown.length * 0.5) {
      return wrapAll(shown.slice(0, lastBreak + 1));
    }

    var lines = allLines.slice(0, maxLines);
    var last = lines[maxLines - 1];
    while (last.length > 1 && ctx.measureText(last + "…").width > maxWidth) {
      last = last.slice(0, -1);
    }
    lines[maxLines - 1] = last.replace(/\s+$/, "") + "…";
    return lines;
  }

  // Same greedy word-wrap as wrapCanvasLines, but honors the author's own
  // line/paragraph breaks instead of flattening the whole text into one
  // continuous flow -- Flavor Text Override only (see renderTradingCard),
  // since that's typed by an admin deliberately formatting flavor text,
  // where regular Description is closer to free-form prose that a stray
  // Enter shouldn't visibly restructure.
  function wrapCanvasLinesWithBreaks(ctx, text, maxWidth, maxLines) {
    function wrapOne(t) {
      var words = t.split(/\s+/).filter(Boolean);
      var lines = [];
      var line = "";
      for (var i = 0; i < words.length; i++) {
        var test = line ? line + " " + words[i] : words[i];
        if (line && ctx.measureText(test).width > maxWidth) {
          lines.push(line);
          line = words[i];
        } else {
          line = test;
        }
      }
      if (line) lines.push(line);
      return lines;
    }

    var paragraphs = text.replace(/\r\n?/g, "\n").split(/\n{2,}/);
    var allLines = [];
    paragraphs.forEach(function (para, pIdx) {
      if (pIdx > 0) allLines.push(""); // blank row between paragraphs
      para.split(/\n/).forEach(function (lineText) {
        if (lineText.trim() === "") { allLines.push(""); return; }
        allLines = allLines.concat(wrapOne(lineText));
      });
    });

    if (allLines.length <= maxLines) return allLines;

    var shown = allLines.slice(0, maxLines);
    var lastIdx = shown.length - 1;
    while (lastIdx >= 0 && shown[lastIdx] === "") lastIdx--;
    if (lastIdx >= 0) {
      var last = shown[lastIdx];
      while (last.length > 1 && ctx.measureText(last + "…").width > maxWidth) {
        last = last.slice(0, -1);
      }
      shown[lastIdx] = last.replace(/\s+$/, "") + "…";
    }
    return shown;
  }

  // Flips "Surname, Given name" back to natural reading order for display
  // -- site data has director sometimes entered surname-first (inconsistent
  // with the majority, which are already "Given Surname"). Only fires when
  // the part before the comma is a short (<=2 word) surname, so it doesn't
  // misfire on an actual list of two full names sharing a field.
  function displayName(name) {
    if (!name) return name;
    var m = name.match(/^([^,]+),\s*(.+)$/);
    if (!m) return name;
    var surname = m[1].trim(), rest = m[2].trim();
    if (surname.split(/\s+/).length > 2) return name;
    return rest + " " + surname;
  }

  // Fills a bar/box with a low-alpha dark scrim -- just enough to lift text
  // legibility off the blurred cover-art panel behind it without hiding it;
  // deliberately mostly see-through (20% opaque / 80% transparent) so that
  // backdrop stays visible rather than reading as a solid box.
  function drawCardScrimBar(ctx, x, y, w, h, radius) {
    roundRectPath(ctx, x, y, w, h, radius == null ? 10 : radius);
    ctx.fillStyle = "rgba(10,8,6,0.2)";
    ctx.fill();
  }

  // OPM cards' title/type bars are solid yellow instead of a scrim -- see
  // OPM_* constants and isOPM in renderTradingCard().
  function drawCardSolidBar(ctx, x, y, w, h, color, radius) {
    roundRectPath(ctx, x, y, w, h, radius == null ? 10 : radius);
    ctx.fillStyle = color;
    ctx.fill();
  }

  // OPM (Original Pilipino Music) gets its own card theme referencing the
  // Philippine flag instead of the usual hashed genre color -- red/blue
  // split background with a white triangle at top, yellow title/type bars,
  // and a white facts box with dark text (the one place cards use dark
  // text on a light fill instead of light text on a dark one).
  var OPM_RED = "#CE1126";
  var OPM_BLUE = "#0038A8";
  var OPM_YELLOW = "#FCD116";
  var OPM_TEXT = "#1A1A1A";

  // Cover-fit crop (like CSS background-size: cover) -- scales the image up
  // just enough to fill the target box on its shorter axis, then centers
  // and lets the longer axis overflow, so the box is always fully covered
  // with no letterboxing. `overscan` inflates the fill slightly beyond the
  // box so a blur filter applied afterward doesn't soften/fade the edges
  // right at the visible boundary (blur samples past the image's own drawn
  // edge, which would otherwise show as a faint fade at the panel's rim).
  function drawCoverFitImage(ctx, img, x, y, w, h, overscan) {
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    var scale = Math.max(w / iw, h / ih) * (overscan || 1);
    var dw = iw * scale, dh = ih * scale;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }

  // Top-to-bottom gradient fill for the outer border, using the genre
  // color(s) that were previously a flat fill -- darkens slightly toward
  // the bottom rather than the flat-noise texture attempt, which turned
  // out to not read as intended.
  function cardVerticalGradient(ctx, color) {
    var g = ctx.createLinearGradient(0, 0, 0, CARD_H);
    g.addColorStop(0, color);
    g.addColorStop(1, darkenColor(color, 0.72));
    return g;
  }

  // Facts to fall back on when a video has no description (most don't) --
  // everything creditsHtml() shows except Director (already the type line)
  // and release date/year (already in the footer). Country is deliberately
  // excluded -- it already shows as the flag badge in the type bar, so
  // repeating it here would be redundant, and an entry whose only fact is
  // its country should fall through to the blank-box watermark instead of
  // showing a lone text line. Deliberately NOT run through displayName():
  // unlike director, these fields sometimes hold a comma-separated list of
  // several people (e.g. two producers) rather than one surname-first
  // name, and flipping would mangle a list.
  function cardFactLines(row) {
    var lines = [];
    if (row.studio) lines.push(row.studio);
    if (row.producer) lines.push("Produced by " + row.producer);
    if (row.dp) lines.push("DP: " + row.dp);
    if (row.editor) lines.push("Edited by " + row.editor);
    if (row.choreographer) lines.push("Choreography by " + row.choreographer);
    return lines;
  }

  function renderTradingCard(row) {
    var genres = row.genres || [];
    var isOPM = genres.some(function (g) { return String(g).trim().toLowerCase() === "opm"; });
    var borderColors = isOPM ? [OPM_BLUE] : [genreCardColor(genres[0])];
    if (!isOPM && genres[1]) borderColors.push(genreCardColor(genres[1]));
    var accentDark = darkenColor(borderColors[0], 0.45);

    var flagIsoCode = row.country ? countryIsoCode(normalizeCountry(row.country)) : "";

    return Promise.all([
      loadRowThumbForCard(row),
      loadMvgLogoImage(),
      loadCountryFlagImage(flagIsoCode)
    ]).then(function (results) {
      var thumbImg = results[0], logoImg = results[1], flagImg = results[2];
      var canvas = document.createElement("canvas");
      canvas.width = CARD_W;
      canvas.height = CARD_H;
      var ctx = canvas.getContext("2d");

      roundRectPath(ctx, 0, 0, CARD_W, CARD_H, cardPx(36));
      ctx.save();
      ctx.clip();
      if (isOPM) {
        ctx.fillStyle = OPM_RED;
        ctx.fillRect(0, 0, CARD_W / 2, CARD_H);
        ctx.fillStyle = OPM_BLUE;
        ctx.fillRect(CARD_W / 2, 0, CARD_W / 2, CARD_H);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(CARD_W, 0);
        ctx.lineTo(CARD_W / 2, CARD_H * 0.42);
        ctx.closePath();
        ctx.fillStyle = "#FFFFFF";
        ctx.fill();
      } else {
        ctx.fillStyle = cardVerticalGradient(ctx, borderColors[0]);
        ctx.fillRect(0, 0, CARD_W, CARD_H);
        if (borderColors[1]) {
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(CARD_W, 0);
          ctx.lineTo(CARD_W, CARD_H);
          ctx.closePath();
          ctx.fillStyle = cardVerticalGradient(ctx, borderColors[1]);
          ctx.fill();
        }
      }
      ctx.restore();

      var panelX = CARD_BORDER, panelY = CARD_BORDER;
      var panelW = CARD_W - CARD_BORDER * 2, panelH = CARD_H - CARD_BORDER * 2;
      var panelDark = "rgba(247,243,232,0.35)";
      roundRectPath(ctx, panelX, panelY, panelW, panelH, cardPx(24));

      // Panel background is the video's own cover art, cropped to fill,
      // blurred/darkened/desaturated so it reads as texture rather than a
      // competing image, then washed with the border color so it ties into
      // the border -- same treatment as every other card, except OPM washes
      // neutral black/white (fully desaturated, darker) instead of a genre
      // color, since red/blue/yellow already carry the card's color and a
      // colored wash here would compete with them. Falls back to a flat
      // dark tint (no blur needed) when there's no thumbnail to work with.
      ctx.save();
      ctx.clip();
      if (thumbImg) {
        ctx.filter = isOPM
          ? "blur(" + cardPx(24) + "px) saturate(0%) brightness(60%)"
          : "blur(" + cardPx(24) + "px) saturate(45%) brightness(70%)";
        drawCoverFitImage(ctx, thumbImg, panelX, panelY, panelW, panelH, 1.15);
        ctx.filter = "none";
        if (!isOPM) {
          ctx.fillStyle = borderColors[0];
          ctx.globalAlpha = 0.38;
          ctx.fillRect(panelX, panelY, panelW, panelH);
          ctx.globalAlpha = 1;
        }
      } else {
        ctx.fillStyle = isOPM ? "#1A1A1A" : darkenColor(borderColors[0], 0.35);
        ctx.fillRect(panelX, panelY, panelW, panelH);
      }
      ctx.restore();

      ctx.strokeStyle = panelDark;
      ctx.lineWidth = cardPx(2);
      ctx.stroke();

      var pad = cardPx(18);
      var contentX = panelX + pad;
      var contentW = panelW - pad * 2;
      var cursorY = panelY + pad;

      var titleBarH = cardPx(64);
      if (isOPM) drawCardSolidBar(ctx, contentX, cursorY, contentW, titleBarH, OPM_YELLOW);
      else drawCardScrimBar(ctx, contentX, cursorY, contentW, titleBarH);
      ctx.strokeStyle = accentDark;
      ctx.lineWidth = cardPx(1.5);
      ctx.stroke();
      ctx.textBaseline = "middle";
      var titleBarMidY = cursorY + titleBarH / 2;
      ctx.font = "600 " + cardPx(30) + "px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.fillStyle = isOPM ? OPM_TEXT : "#F7F3E8";
      var artistText = row.artist || "";
      ctx.font = cardPx(20) + "px -apple-system, BlinkMacSystemFont, sans-serif";
      var artistMaxW = contentW * 0.4;
      artistText = truncateToWidth(ctx, artistText, artistMaxW);
      var artistW = ctx.measureText(artistText).width;
      ctx.font = "600 " + cardPx(30) + "px -apple-system, BlinkMacSystemFont, sans-serif";
      var titleMaxW = contentW - cardPx(32) - (artistText ? artistW + cardPx(20) : 0);
      var titleText = truncateToWidth(ctx, row.song || "Untitled", titleMaxW);
      ctx.textAlign = "left";
      ctx.fillText(titleText, contentX + cardPx(16), titleBarMidY);
      if (artistText) {
        ctx.font = cardPx(20) + "px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.fillStyle = isOPM ? "rgba(26,26,26,0.72)" : "rgba(247,243,232,0.72)";
        ctx.textAlign = "right";
        ctx.fillText(artistText, contentX + contentW - cardPx(16), titleBarMidY);
      }
      cursorY += titleBarH + cardPx(14);

      // 16:9, matching the source thumbnail's native aspect -- cover-fit
      // cropping into a taller/narrower box (the old 4:3) both lost part
      // of the frame and effectively upscaled a smaller crop of it,
      // exaggerating compression artifacts. No crop needed at 16:9.
      var artH = contentW * (9 / 16);
      drawThumbOrPlaceholder(ctx, thumbImg, contentX, cursorY, contentW, artH);
      roundRectPath(ctx, contentX, cursorY, contentW, artH, cardPx(10));
      ctx.strokeStyle = accentDark;
      ctx.lineWidth = cardPx(1.5);
      ctx.stroke();
      cursorY += artH + cardPx(14);

      var typeBarH = cardPx(48);
      if (isOPM) drawCardSolidBar(ctx, contentX, cursorY, contentW, typeBarH, OPM_YELLOW);
      else drawCardScrimBar(ctx, contentX, cursorY, contentW, typeBarH);
      ctx.strokeStyle = accentDark;
      ctx.lineWidth = cardPx(1.5);
      ctx.stroke();
      ctx.font = "600 " + cardPx(22) + "px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.fillStyle = isOPM ? OPM_TEXT : "#F7F3E8";
      var typeLineMidY = cursorY + typeBarH / 2;
      var flagDrawW = 0;
      if (flagImg) {
        var flagDrawH = cardPx(26);
        flagDrawW = flagImg.naturalWidth / flagImg.naturalHeight * flagDrawH;
        var flagX = contentX + contentW - cardPx(16) - flagDrawW;
        var flagY = typeLineMidY - flagDrawH / 2;
        roundRectPath(ctx, flagX, flagY, flagDrawW, flagDrawH, cardPx(3));
        ctx.save();
        ctx.clip();
        ctx.drawImage(flagImg, flagX, flagY, flagDrawW, flagDrawH);
        ctx.restore();
        ctx.strokeStyle = "rgba(255,255,255,0.35)";
        ctx.lineWidth = cardPx(1);
        ctx.stroke();
      }
      ctx.textAlign = "left";
      var typeLineText = row.director ? "Directed by " + displayName(row.director) : (row.category || "Music Video");
      var typeLineMaxW = contentW - cardPx(32) - (flagImg ? flagDrawW + cardPx(12) : 0);
      ctx.fillText(truncateToWidth(ctx, typeLineText, typeLineMaxW), contentX + cardPx(16), typeLineMidY);
      cursorY += typeBarH + cardPx(14);

      var bottomReserve = cardPx(56);
      var boxY = cursorY;
      var boxH = panelY + panelH - pad - bottomReserve - cursorY;
      roundRectPath(ctx, contentX, boxY, contentW, boxH, cardPx(10));
      ctx.fillStyle = isOPM ? "#FFFFFF" : "rgba(10,8,6,0.2)";
      ctx.fill();
      ctx.strokeStyle = accentDark;
      ctx.lineWidth = cardPx(1.5);
      ctx.stroke();

      var boxPad = cardPx(18);
      var boxInnerW = contentW - boxPad * 2;
      var boxCenterX = contentX + contentW / 2;
      var pillH = cardPx(28);
      var lineH = cardPx(28);

      // Genre pill(s) stay pinned to the box's top-left, not part of the
      // floating block below -- only the description/facts (which vary a
      // lot in length, unlike the pill row) get vertically centered, in
      // whatever space is left under the pills.
      ctx.font = cardPx(17) + "px -apple-system, BlinkMacSystemFont, sans-serif";
      var pillWidths = genres.slice(0, 4).map(function (g) { return ctx.measureText(g).width + cardPx(20); });
      var pillsRowW = pillWidths.reduce(function (a, w) { return a + w; }, 0) + Math.max(0, pillWidths.length - 1) * cardPx(8);
      var hasPills = pillWidths.length > 0 && pillsRowW <= boxInnerW;
      if (!hasPills) pillWidths = [];

      var textAreaY = boxY + (hasPills ? boxPad + pillH + cardPx(14) : boxPad);
      var textAreaH = boxY + boxH - boxPad - textAreaY;

      var textLines = [];
      // Flavor Text Override wins over the regular Description here, and
      // only here -- everywhere else on the site (search, list cards, the
      // lightbox) still shows the real Description untouched.
      var hasFTO = !!row.flavorTextOverride;
      var cardFlavorText = row.flavorTextOverride || row.description;
      var usingDescription = !!cardFlavorText;
      var maxTextLines = Math.max(1, Math.floor(textAreaH / lineH));
      if (usingDescription) {
        ctx.font = "italic " + cardPx(22) + "px Georgia, serif";
        // Only FTO's own manual line/paragraph breaks are honored -- regular
        // Description stays free-flowing prose (a stray Enter in there
        // shouldn't visibly restructure the card).
        textLines = hasFTO
          ? wrapCanvasLinesWithBreaks(ctx, cardFlavorText, boxInnerW, maxTextLines)
          : wrapCanvasLines(ctx, cardFlavorText, boxInnerW, maxTextLines);
      } else {
        ctx.font = cardPx(20) + "px -apple-system, BlinkMacSystemFont, sans-serif";
        textLines = cardFactLines(row).slice(0, maxTextLines).map(function (t) { return truncateToWidth(ctx, t, boxInnerW); });
      }

      if (hasPills) {
        var pillX = contentX + boxPad;
        var pillY = boxY + boxPad;
        genres.slice(0, pillWidths.length).forEach(function (g, i) {
          var pillW = pillWidths[i];
          var pillColor = genreCardColor(g);
          roundRectPath(ctx, pillX, pillY, pillW, pillH, cardPx(13));
          ctx.fillStyle = pillColor;
          ctx.globalAlpha = 0.32;
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.strokeStyle = darkenColor(pillColor, 0.45);
          ctx.lineWidth = cardPx(1);
          ctx.stroke();
          ctx.fillStyle = isOPM ? OPM_TEXT : "#F7F3E8";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.font = cardPx(17) + "px -apple-system, BlinkMacSystemFont, sans-serif";
          ctx.fillText(g, pillX + pillW / 2, pillY + pillH / 2);
          pillX += pillW + cardPx(8);
        });
      }

      if (textLines.length) {
        var textBlockY = textAreaY + (textAreaH - textLines.length * lineH) / 2;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillStyle = isOPM
          ? (usingDescription ? "rgba(26,26,26,0.92)" : "rgba(26,26,26,0.8)")
          : (usingDescription ? "rgba(247,243,232,0.92)" : "rgba(247,243,232,0.8)");
        ctx.font = usingDescription ? "italic " + cardPx(22) + "px Georgia, serif" : cardPx(20) + "px -apple-system, BlinkMacSystemFont, sans-serif";
        textLines.forEach(function (line, i) {
          ctx.fillText(line, contentX + boxPad, textBlockY + cardPx(19) + i * lineH);
        });
      } else if (!hasPills) {
        // Nothing at all to show -- same idea as an MTG basic land: a
        // big, faint, centered watermark instead of an empty box.
        if (logoImg) {
          var wmSize = Math.min(boxInnerW, boxH - boxPad * 2) * 0.8;
          var wmCy = boxY + boxH / 2;
          ctx.save();
          ctx.beginPath();
          ctx.arc(boxCenterX, wmCy, wmSize / 2, 0, Math.PI * 2);
          ctx.clip();
          ctx.globalAlpha = 0.14;
          ctx.filter = "saturate(0%)";
          ctx.drawImage(logoImg, boxCenterX - wmSize / 2, wmCy - wmSize / 2, wmSize, wmSize);
          ctx.restore();
        }
      }

      var bottomY = panelY + panelH - pad;
      ctx.font = cardPx(18) + "px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.fillStyle = "rgba(247,243,232,0.6)";
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      var metaText = [row.category, row.year].filter(Boolean).join(" · ");
      if (metaText) ctx.fillText(metaText, contentX, bottomY);

      if (logoImg) {
        var logoR = cardPx(22);
        var logoCx = contentX + contentW - logoR;
        var logoCy = bottomY - logoR + cardPx(6);
        ctx.save();
        ctx.beginPath();
        ctx.arc(logoCx, logoCy, logoR, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(logoImg, logoCx - logoR, logoCy - logoR, logoR * 2, logoR * 2);
        ctx.restore();
        ctx.beginPath();
        ctx.arc(logoCx, logoCy, logoR, 0, Math.PI * 2);
        ctx.strokeStyle = panelDark;
        ctx.lineWidth = cardPx(1.5);
        ctx.stroke();
      }

      return canvas;
    });
  }

  function downloadCanvasAsPng(canvas, filename) {
    canvas.toBlob(function (blob) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }, "image/png");
  }

  // ---- Trading card hover preview ------------------------------------------
  // Hovering "Download trading card" shows the actual rendered card in a
  // small floating popup instead of making the visitor download blind.
  // Reuses renderTradingCard() itself (not a separate lightweight preview
  // path) so what's previewed is guaranteed to match the real download
  // pixel-for-pixel, and caches the canvas per row so re-hovering the same
  // entry (or hovering right before actually clicking) is instant instead
  // of re-running image loads every time.
  var cardPreviewCache = {};
  var cardPreviewPopupEl = null;
  var cardPreviewHoverTimer = null;
  var cardPreviewRequestId = 0;

  function getCardPreviewPopup() {
    if (!cardPreviewPopupEl) {
      cardPreviewPopupEl = document.createElement("div");
      cardPreviewPopupEl.className = "card-preview-popup";
      cardPreviewPopupEl.hidden = true;
      document.body.appendChild(cardPreviewPopupEl);
    }
    return cardPreviewPopupEl;
  }

  function positionCardPreviewPopup(popup, anchorEl) {
    var rect = anchorEl.getBoundingClientRect();
    var popupRect = popup.getBoundingClientRect();
    var left = rect.left + rect.width / 2 - popupRect.width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - popupRect.width - 8));
    var top = rect.top - popupRect.height - 10;
    var flipBelow = top < 8;
    if (flipBelow) top = rect.bottom + 10;
    popup.style.left = left + "px";
    popup.style.top = top + "px";
    popup.classList.toggle("is-below", flipBelow);
  }

  function hideCardPreviewPopup() {
    clearTimeout(cardPreviewHoverTimer);
    cardPreviewRequestId++; // invalidates any in-flight render from resolving into a now-stale popup
    if (cardPreviewPopupEl) cardPreviewPopupEl.hidden = true;
  }

  function showCardPreviewFor(linkEl, row) {
    var popup = getCardPreviewPopup();
    var thisRequest = ++cardPreviewRequestId;
    var cached = cardPreviewCache[row.rowNum];
    if (cached) {
      popup.innerHTML = "";
      popup.appendChild(cached);
      popup.hidden = false;
      positionCardPreviewPopup(popup, linkEl);
      return;
    }
    popup.innerHTML = '<div class="card-preview-loading">Loading preview…</div>';
    popup.hidden = false;
    positionCardPreviewPopup(popup, linkEl);
    renderTradingCard(row).then(function (canvas) {
      cardPreviewCache[row.rowNum] = canvas;
      if (thisRequest !== cardPreviewRequestId) return; // moved on before this finished
      popup.innerHTML = "";
      popup.appendChild(canvas);
      positionCardPreviewPopup(popup, linkEl);
    }).catch(function (err) {
      console.error("Card preview failed:", err);
      if (thisRequest === cardPreviewRequestId) popup.hidden = true;
    });
  }

  els.lightbox.addEventListener("mouseover", function (e) {
    var link = e.target.closest(".lightbox-card-link");
    if (!link || link.contains(e.relatedTarget)) return;
    var row = findRowByNum(link.getAttribute("data-rownum"));
    if (!row) return;
    clearTimeout(cardPreviewHoverTimer);
    cardPreviewHoverTimer = setTimeout(function () { showCardPreviewFor(link, row); }, 150);
  });

  els.lightbox.addEventListener("mouseout", function (e) {
    var link = e.target.closest(".lightbox-card-link");
    if (!link || link.contains(e.relatedTarget)) return;
    hideCardPreviewPopup();
  });

  // ---- Username Moderation ------------------------------------------------
  // Two independent live lists: flaggedUsernames (Function-maintained, see
  // onUsernameWritten in functions/index.js -- a basic wordlist match,
  // first-pass only) and reservedUsernames (fully admin-managed here,
  // blocks self-service claiming in the usernames/{key} create rule).
  var adminFlaggedUnsub = null;
  var adminReservedUnsub = null;

  function adminUsernameStatus(text, isError) {
    els.adminUsernamesStatus.textContent = text;
    els.adminUsernamesStatus.className = "admin-status" + (isError ? " is-error" : "");
    els.adminUsernamesStatus.hidden = !text;
  }

  function renderAdminFlaggedList(rows) {
    els.adminFlaggedCount.textContent = rows.length;
    els.adminFlaggedList.innerHTML = rows.length
      ? rows.map(function (r) {
          return (
            '<div class="admin-row">' +
              '<div class="admin-row-main">' +
                '<div class="admin-row-title">' + escapeHtml(r.display) + "</div>" +
                '<div class="admin-row-sub">uid: ' + escapeHtml(r.uid) + "</div>" +
              "</div>" +
              '<div class="admin-row-actions">' +
                '<button type="button" class="admin-row-btn" data-flag-dismiss="' + escapeHtml(r.key) + '">Dismiss</button>' +
                '<button type="button" class="admin-row-btn admin-row-btn-danger" data-flag-reset="' + escapeHtml(r.key) + '" data-uid="' + escapeHtml(r.uid) + '">Reset</button>' +
              "</div>" +
            "</div>"
          );
        }).join("")
      : '<p class="admin-empty">Nothing currently flagged.</p>';
  }

  function renderAdminReservedList(rows) {
    els.adminReservedCount.textContent = rows.length;
    els.adminReservedList.innerHTML = rows.length
      ? rows.map(function (r) {
          return (
            '<div class="admin-row">' +
              '<div class="admin-row-main"><div class="admin-row-title">' + escapeHtml(r.key) + "</div></div>" +
              '<div class="admin-row-actions">' +
                '<button type="button" class="admin-row-btn admin-row-btn-danger" data-reserved-remove="' + escapeHtml(r.key) + '">Remove</button>' +
              "</div>" +
            "</div>"
          );
        }).join("")
      : '<p class="admin-empty">None reserved yet.</p>';
  }

  function goAdminUsernames() {
    state.adminReturnView = "landing";
    showAdminUsernamesView();
    adminUsernameStatus("");
    if (adminFlaggedUnsub) adminFlaggedUnsub();
    adminFlaggedUnsub = db.collection("flaggedUsernames").onSnapshot(function (snap) {
      renderAdminFlaggedList(snap.docs.map(function (doc) { return Object.assign({ key: doc.id }, doc.data()); }));
    }, function (err) {
      console.error("Flagged usernames load failed:", err);
      adminUsernameStatus("Couldn't load flagged usernames: " + err.message, true);
    });
    if (adminReservedUnsub) adminReservedUnsub();
    adminReservedUnsub = db.collection("reservedUsernames").onSnapshot(function (snap) {
      renderAdminReservedList(snap.docs.map(function (doc) { return { key: doc.id }; }).sort(function (a, b) { return a.key.localeCompare(b.key); }));
    }, function (err) {
      console.error("Reserved usernames load failed:", err);
      adminUsernameStatus("Couldn't load reserved usernames: " + err.message, true);
    });
  }

  els.adminGoUsernamesBtn.addEventListener("click", goAdminUsernames);
  els.adminUsernamesBackBtn.addEventListener("click", function () {
    if (adminFlaggedUnsub) { adminFlaggedUnsub(); adminFlaggedUnsub = null; }
    if (adminReservedUnsub) { adminReservedUnsub(); adminReservedUnsub = null; }
    showAdminLanding();
  });

  els.adminReservedAddBtn.addEventListener("click", function () {
    var raw = els.adminReservedInput.value.trim();
    if (!raw) return;
    var key = raw.toLowerCase();
    if (!/^[a-z0-9_]{3,30}$/.test(key)) {
      adminUsernameStatus("3-30 characters, letters/numbers/underscore only.", true);
      return;
    }
    els.adminReservedAddBtn.disabled = true;
    db.collection("reservedUsernames").doc(key).set({ addedAt: firebase.firestore.FieldValue.serverTimestamp() }).then(function () {
      els.adminReservedInput.value = "";
      adminUsernameStatus("");
    }).catch(function (err) {
      console.error("Reserving username failed:", err);
      adminUsernameStatus("Couldn't reserve: " + err.message, true);
    }).finally(function () {
      els.adminReservedAddBtn.disabled = false;
    });
  });

  els.adminReservedList.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-reserved-remove]");
    if (!btn) return;
    db.collection("reservedUsernames").doc(btn.getAttribute("data-reserved-remove")).delete().catch(function (err) {
      console.error("Un-reserving username failed:", err);
      adminUsernameStatus("Couldn't remove: " + err.message, true);
    });
  });

  els.adminFlaggedList.addEventListener("click", function (e) {
    var dismissBtn = e.target.closest("[data-flag-dismiss]");
    if (dismissBtn) {
      db.collection("flaggedUsernames").doc(dismissBtn.getAttribute("data-flag-dismiss")).delete().catch(function (err) {
        console.error("Dismissing flag failed:", err);
        adminUsernameStatus("Couldn't dismiss: " + err.message, true);
      });
      return;
    }
    var resetBtn = e.target.closest("[data-flag-reset]");
    if (resetBtn) {
      var key = resetBtn.getAttribute("data-flag-reset");
      var uid = resetBtn.getAttribute("data-uid");
      if (!window.confirm("Reset this username? The account loses it immediately and can pick a new one.")) return;
      resetBtn.disabled = true;
      Promise.all([
        db.collection("usernames").doc(key).delete(),
        db.collection("users").doc(uid).set({ username: firebase.firestore.FieldValue.delete() }, { merge: true })
      ]).catch(function (err) {
        console.error("Resetting username failed:", err);
        adminUsernameStatus("Couldn't reset: " + err.message, true);
      }).finally(function () {
        resetBtn.disabled = false;
      });
    }
  });

  els.openAdminBtn.addEventListener("click", openAdminModal);

  function updateAdminBadge(el, count) {
    el.textContent = String(count);
    el.hidden = count === 0;
  }

  // Landing-view badge counts -- lightweight equality-only queries (no
  // orderBy, so no composite index needed), refreshed each time the admin
  // panel is opened rather than kept live, since this is an admin-only,
  // low-traffic panel.
  function refreshAdminLandingBadges() {
    db.collection("submissions").where("status", "==", "pending").get().then(function (snap) {
      updateAdminBadge(els.adminSubmissionsBadge, snap.size);
    }).catch(function () {});
    db.collection("editSuggestions").where("status", "==", "pending").get().then(function (snap) {
      updateAdminBadge(els.adminSuggestionsBadge, snap.size);
    }).catch(function () {});
    db.collection("verificationRequests").where("status", "==", "pending").get().then(function (snap) {
      updateAdminBadge(els.adminVerificationsBadge, snap.size);
    }).catch(function () {});
    db.collection("flaggedUsernames").get().then(function (snap) {
      updateAdminBadge(els.adminFlaggedUsernamesBadge, snap.size);
    }).catch(function () {});
  }

  els.adminGoSubmissionsBtn.addEventListener("click", goAdminSubmissions);
  els.adminSubmissionsBackBtn.addEventListener("click", showAdminLanding);
  els.adminGoSuggestionsBtn.addEventListener("click", goAdminSuggestions);
  els.adminSuggestionsBackBtn.addEventListener("click", showAdminLanding);
  els.adminGoVerificationsBtn.addEventListener("click", goAdminVerifications);
  els.adminVerificationsBackBtn.addEventListener("click", showAdminLanding);

  els.adminGoAddBtn.addEventListener("click", function () { state.adminReturnView = "landing"; showAdminForm(null); });
  els.adminFormCancelBtn.addEventListener("click", returnFromAdminSubview);

  els.adminFormDeleteBtn.addEventListener("click", function () {
    var rowNum = els.adminForm.elements.rowNum.value;
    if (!rowNum) return; // hidden for new/unsaved entries anyway, see showAdminForm()
    var label = (els.adminForm.elements.artist.value || "").trim() + " — " + (els.adminForm.elements.song.value || "").trim();
    deleteRowByAdmin(rowNum, label, function () {}); // already inside the admin modal -- nothing extra to close
  });

  // Opens a YouTube search in a new tab for whatever Artist/Song is
  // currently typed into the form -- lets an admin re-find a video (e.g.
  // one flagged broken by the Data Health scan) without leaving the entry
  // they're editing to go search manually.
  els.adminYoutubeSearchBtn.addEventListener("click", function () {
    var artist = els.adminForm.elements.artist.value.trim();
    var song = els.adminForm.elements.song.value.trim();
    var query = (artist + " " + song).trim() + " music video";
    window.open("https://www.youtube.com/results?search_query=" + encodeURIComponent(query), "_blank", "noopener");
  });

  function runAdminPublish(statusEl) {
    statusEl.textContent = "Publishing snapshot…";
    statusEl.className = "admin-status";
    statusEl.hidden = false;
    return publishSnapshot().then(function (result) {
      statusEl.textContent = "Published " + result.count + " entries to the live site.";
    }).catch(function (err) {
      console.error("Publish failed:", err);
      statusEl.textContent = "Publish failed: " + err.message;
      statusEl.className = "admin-status is-error";
    });
  }

  els.adminGoPublishBtn.addEventListener("click", function () {
    els.adminGoPublishBtn.disabled = true;
    runAdminPublish(els.adminLandingStatus).then(function () {
      els.adminGoPublishBtn.disabled = false;
    });
  });

  els.adminForm.addEventListener("submit", function (e) {
    e.preventDefault();

    var formData = new FormData(els.adminForm);
    var existingRowNum = String(formData.get("rowNum") || "").trim();
    var isNew = !existingRowNum;
    var submissionId = isNew ? state.adminSubmissionId : null;

    els.adminFormSaveBtn.disabled = true;
    els.adminFormStatus.hidden = true;

    // New entries reserve a fresh ID via meta/counters (1 read + 1 write,
    // regardless of whether the full list was ever loaded) instead of
    // scanning state.adminRows for the current max.
    var rowNumPromise = isNew ? reserveRowNums(1).then(function (ids) { return ids[0]; }) : Promise.resolve(existingRowNum);

    rowNumPromise.then(function (rowNum) {
      var feature = formData.get("feature") === "on";
      var spotlight = formData.get("spotlight") === "on";
      var sponsored = formData.get("sponsored") === "on";
      var backdoor = formData.get("backdoor") === "on";
      var wasFeature = state.adminFormOriginal ? state.adminFormOriginal.feature : false;
      var wasSpotlight = state.adminFormOriginal ? state.adminFormOriginal.spotlight : false;
      var genres = String(formData.get("genres") || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);

      function field(name) { return String(formData.get(name) || "").trim(); }

      var doc = {
        rowNum: rowNum,
        artist: field("artist"),
        song: field("song"),
        director: field("director"),
        // Admin-only -- deliberately excluded from publishSnapshot()/
        // scripts/publish-snapshot.js so it never lands in the public
        // catalog/snapshot.json. Firestore's own `videos` collection is
        // already admin-only read/write per firestore.rules, so this is
        // never exposed even to a visitor querying Firestore directly.
        submitterEmail: field("submitterEmail"),
        category: field("category"),
        youtube: field("youtube"),
        vimeo: field("vimeo"),
        mvg: field("mvg"),
        year: field("year"),
        releaseDate: field("releaseDate"),
        studio: field("studio"),
        producer: field("producer"),
        dp: field("dp"),
        editor: field("editor"),
        choreographer: field("choreographer"),
        country: field("country"),
        genres: genres,
        description: field("description"),
        flavorTextOverride: field("flavorTextOverride"),
        feature: feature,
        spotlight: spotlight,
        sponsored: sponsored,
        backdoor: backdoor,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      if (isNew) doc.createdAt = firebase.firestore.FieldValue.serverTimestamp();
      // Only touch *At when a flag actually flips -- leave an already-true
      // flag's original timestamp alone so cap-eviction ordering stays correct.
      if (feature !== wasFeature) doc.featureAt = feature ? firebase.firestore.FieldValue.serverTimestamp() : null;
      if (spotlight !== wasSpotlight) doc.spotlightAt = spotlight ? firebase.firestore.FieldValue.serverTimestamp() : null;

      // Vimeo has no predictable thumbnail URL like YouTube's i.ytimg.com --
      // resolved once here via oEmbed rather than per-visitor (see
      // getRowThumbUrl()). Merge write below, so only set the key on
      // success -- a transient fetch failure shouldn't null out a
      // thumbnail already stored from a previous save.
      var vimeoId = !doc.youtube ? extractVimeoId(doc.vimeo) : null;
      var thumbPromise = vimeoId
        ? fetchVimeoThumbnail(vimeoId).then(function (thumb) { if (thumb) doc.vimeoThumb = thumb; })
        : Promise.resolve();

      return thumbPromise.then(function () {
        if (!submissionId) return db.collection("videos").doc(rowNum).set(doc, { merge: true });
        // From the Submissions queue -- save and resolve in one batch, so an
        // entry can't be created while its submission stays pending.
        var batch = db.batch();
        batch.set(db.collection("videos").doc(rowNum), doc, { merge: true });
        batch.update(db.collection("submissions").doc(submissionId), submissionResolution("approved", rowNum));
        return batch.commit();
      }).then(function () {
        var evictions = [];
        if (feature && !wasFeature) evictions.push(enforceCap("feature", "featureAt", 30));
        if (spotlight && !wasSpotlight) evictions.push(enforceCap("spotlight", "spotlightAt", SPOTLIGHT_COUNT));
        return Promise.all(evictions);
      }).then(function () {
        var label = (isNew ? "Added " : "Updated ") + doc.artist + " — " + doc.song + ".";
        // Auto-publish here too now (matches bulk import) -- a save that
        // doesn't show up on the live site until a separate manual click was
        // the #1 point of confusion. Publish failure doesn't roll back the
        // save; it's reported alongside it and the Publish button still
        // works as a manual retry.
        var publishPromise = publishSnapshot().then(function (result) {
          return label + " Published " + result.count + " entries to the live site.";
        }).catch(function (err) {
          console.error("Publish failed:", err);
          return label + " (Publish failed: " + err.message + " -- use the Publish button to retry.)";
        });

        // A single edit opened straight from the lightbox never loaded the
        // full list -- just close instead of paying for a ~13k-doc read only
        // to show a list the admin didn't ask for. From the landing
        // shortcut, there's no list to refresh either -- go back to landing
        // with a confirmation. "list" means this came from a
        // manage-entries.html deep link (see applyAdminDeepLink()) -- no
        // in-modal list to patch, just send them back to that page.
        if (state.adminReturnView === "lightbox") {
          dismissTopModal();
          publishPromise.catch(function () {}); // fire-and-forget, no status UI left to show it on
        } else if (state.adminReturnView === "list") {
          publishPromise.catch(function () {}); // fire-and-forget, no status UI left to show it on
          location.href = "manage-entries.html";
        } else {
          if (submissionId) approvedThisSession.push(doc);
          upsertAdminRowLocal(rowNum, doc);
          showAdminLanding();
          els.adminLandingStatus.textContent = label + " Publishing…";
          els.adminLandingStatus.className = "admin-status";
          els.adminLandingStatus.hidden = false;
          publishPromise.then(function (text) { els.adminLandingStatus.textContent = text; });
        }
      });
    }).catch(function (err) {
      console.error("Admin save failed:", err);
      els.adminFormStatus.textContent = "Save failed: " + err.message;
      els.adminFormStatus.hidden = false;
      els.adminFormSaveBtn.disabled = false;
    });
  });

  els.submitModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  els.submitForm.addEventListener("submit", function (e) {
    e.preventDefault();

    var formData = new FormData(els.submitForm);
    // Honeypot: real visitors never see or fill this field.
    if (formData.get("website")) return;

    // YouTube and Vimeo are both optional individually (see index.html) so
    // one field doesn't force a submitter with the other kind of link to
    // fill in something fake -- but the entry needs at least one.
    if (!String(formData.get("youtube") || "").trim() && !String(formData.get("vimeo") || "").trim()) {
      els.submitVideoLinkHint.hidden = false;
      return;
    }
    els.submitVideoLinkHint.hidden = true;

    if (!SUBMIT_WEBAPP_URL) {
      console.error("SUBMIT_WEBAPP_URL isn't configured yet.");
      return;
    }

    els.submitFormBtn.disabled = true;
    els.submitFormStatus.hidden = true;

    // Two independent copies: the admin Submissions queue (Firestore) and
    // the original Google Sheet. Either one landing means it was received.
    var sheetSave = fetch(SUBMIT_WEBAPP_URL, { method: "POST", body: formData }).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return true;
    }).catch(function (err) { console.error("Sheet submission failed:", err); return false; });
    var queueSave = saveSubmissionToQueue(formData).then(function () { return true; })
      .catch(function (err) { console.error("Queue submission failed:", err); return false; });

    Promise.all([sheetSave, queueSave])
      .then(function (saved) {
        if (!saved[0] && !saved[1]) throw new Error("Neither copy was saved");
        els.submitForm.reset();
        els.submitFormStatus.hidden = true;
        // A dedicated popup (with the Ko-fi ask from the Support page,
        // plus Go back/Submit again) replaces the old inline status
        // message + 2.2s auto-close -- reads unmistakably as "something
        // just happened" instead of a content change that's easy to miss
        // on a long form, and gives an explicit next action.
        closeSubmitModal();
        openSubmitThanksModal();
      })
      .catch(function (err) {
        console.error("Submission failed:", err);
        els.submitFormStatus.textContent = "Something went wrong -- please try again in a moment.";
        els.submitFormStatus.className = "submit-form-status is-error";
        els.submitFormStatus.hidden = false;
      })
      .finally(function () {
        els.submitFormBtn.disabled = false;
      });
  });

  els.submitThanksBack.addEventListener("click", dismissTopModal);

  els.submitThanksAgain.addEventListener("click", function () {
    closeSubmitThanksModal();
    openSubmitModal();
  });

  // The widen button lives inside the per-entry HTML openLightbox() regenerates,
  // so it's queried fresh each time rather than cached — a stale reference would
  // point at a node that's already gone.
  function applyLightboxSize() {
    var isLarge = state.lightboxSize === "large";
    els.lightboxPanel.classList.toggle("size-large", isLarge);
    // The panel's own width changes via a CSS transition (see .lightbox-panel
    // in styles.css), which the video frame's position:fixed sync (see
    // dockLightboxVideoFrame() in app.js) only otherwise picks up on a
    // scroll/resize event -- resync now for immediate feedback, and again
    // once the transition finishes for the final settled size.
    syncLightboxDockPosition();
    var btn = els.lightboxContent.querySelector(".lightbox-widen-btn");
    if (!btn) return;
    btn.textContent = isLarge ? "⤡" : "⤢";
    btn.title = isLarge ? "Shrink player" : "Widen player";
  }

  // Visual-only crop -- YouTube embeds are still fed the real 16:9 video,
  // this just scales the iframe up and clips the left/right edges via the
  // frame's overflow:hidden (see .lightbox-video-frame.is-crop-4-3 in
  // styles.css), so nothing actually changes about the source video.
  function applyLightboxCrop() {
    var frame = document.getElementById("lightboxVideoFrame");
    var btn = els.lightboxContent.querySelector(".lightbox-crop-btn");
    if (!btn) return;
    var isCropped = !!state.lightboxCrop;
    if (frame) frame.classList.toggle("is-crop-4-3", isCropped);
    btn.classList.toggle("is-active", isCropped);
    btn.title = isCropped ? "Restore 16:9" : "Crop to 4:3";
  }

  var lightboxReportMenuEl = null;
  function getLightboxReportMenu() {
    if (!lightboxReportMenuEl) {
      lightboxReportMenuEl = document.createElement("div");
      lightboxReportMenuEl.className = "lightbox-report-menu";
      lightboxReportMenuEl.hidden = true;
      document.body.appendChild(lightboxReportMenuEl);
    }
    return lightboxReportMenuEl;
  }
  function hideLightboxReportMenu() {
    if (lightboxReportMenuEl) lightboxReportMenuEl.hidden = true;
  }
  function toggleLightboxReportMenu(btn) {
    var menu = getLightboxReportMenu();
    if (!menu.hidden && menu.dataset.forBtn === btn.getAttribute("data-rownum")) {
      hideLightboxReportMenu();
      return;
    }
    menu.dataset.forBtn = btn.getAttribute("data-rownum");
    menu.innerHTML =
      '<a href="' + escapeHtml(btn.getAttribute("data-report-url")) + '" target="_blank" rel="noopener noreferrer" class="lightbox-report-menu-item lightbox-report-form-link" data-rownum="' + escapeHtml(btn.getAttribute("data-rownum")) + '">Report a problem</a>' +
      '<button type="button" class="lightbox-report-menu-item lightbox-suggest-edit-item" data-rownum="' + escapeHtml(btn.getAttribute("data-rownum")) + '">Suggest an edit</button>';
    menu.hidden = false;
    var rect = btn.getBoundingClientRect();
    var menuRect = menu.getBoundingClientRect();
    var left = Math.max(8, Math.min(rect.left, window.innerWidth - menuRect.width - 8));
    var top = rect.bottom + 6;
    menu.style.left = left + "px";
    menu.style.top = top + "px";
  }
  document.addEventListener("click", function (e) {
    if (!lightboxReportMenuEl || lightboxReportMenuEl.hidden) return;
    // The menu is appended to document.body (so it can float above the
    // lightbox/TV modal), not inside #lightbox -- so its own click handling
    // has to live here rather than in #lightbox's delegated listener, which
    // never sees clicks on it since it isn't a DOM descendant.
    var suggestItem = e.target.closest(".lightbox-suggest-edit-item");
    if (suggestItem) {
      hideLightboxReportMenu();
      openSuggestEditModal(suggestItem.getAttribute("data-rownum"));
      return;
    }
    var reportFormLink = e.target.closest(".lightbox-report-form-link");
    if (reportFormLink) {
      // Doesn't preventDefault -- the link's own target="_blank" navigation
      // (opening the Google Form) proceeds exactly as before this was added.
      writeReportRecord(reportFormLink.getAttribute("data-rownum"));
      hideLightboxReportMenu();
      return;
    }
    if (e.target.closest(".lightbox-report-menu-item")) { hideLightboxReportMenu(); return; }
    if (e.target.closest(".lightbox-report-menu") || e.target.closest(".lightbox-report-menu-btn")) return;
    hideLightboxReportMenu();
  });

  els.lightbox.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) {
      // A backdrop click is a likely misclick (the X button is a deliberate,
      // targeted action either way) -- for a video that's actually playing,
      // soften it into a floating mini player instead of killing playback.
      if (e.target.closest(".lightbox-backdrop") && state.lightboxRowNum && state.lightboxPlayer) {
        softCloseLightboxToPip();
      } else {
        dismissTopModal();
      }
      return;
    }
    if (e.target.closest(".lightbox-widen-btn")) {
      state.lightboxSize = state.lightboxSize === "large" ? "small" : "large";
      saveLightboxSizePref(state.lightboxSize);
      applyLightboxSize();
      return;
    }
    if (e.target.closest(".lightbox-crop-btn")) {
      state.lightboxCrop = !state.lightboxCrop;
      saveLightboxCropPref(state.lightboxCrop);
      applyLightboxCrop();
      return;
    }
    var reportMenuBtn = e.target.closest(".lightbox-report-menu-btn");
    if (reportMenuBtn) {
      e.stopPropagation();
      toggleLightboxReportMenu(reportMenuBtn);
      return;
    }
    var adminEditBtn = e.target.closest(".lightbox-admin-edit-btn");
    if (adminEditBtn) {
      openAdminEditForRow(adminEditBtn.getAttribute("data-rownum"));
      return;
    }
    var adminDeleteBtn = e.target.closest(".lightbox-admin-delete-btn");
    if (adminDeleteBtn) {
      deleteRowFromLightbox(adminDeleteBtn.getAttribute("data-rownum"), adminDeleteBtn.getAttribute("data-label"));
      return;
    }
    var adminCoverBtn = e.target.closest(".lightbox-admin-cover-btn");
    if (adminCoverBtn) {
      var coverRow = findRowByNum(adminCoverBtn.getAttribute("data-rownum"));
      if (coverRow) downloadCoverArt(coverRow, adminCoverBtn);
      return;
    }
    var favBtn = e.target.closest(".lightbox-fav-btn");
    if (favBtn) {
      var nowFavorite = toggleFavorite(favBtn.getAttribute("data-rownum"));
      favBtn.classList.toggle("is-active", nowFavorite);
      favBtn.textContent = nowFavorite ? "♥" : "♡";
      renderFavoritesStrip(state.rows);
      return;
    }
    var shareBtn = e.target.closest(".lightbox-share-btn");
    if (shareBtn) {
      handleShareButtonClick(shareBtn);
      return;
    }
    var cardBtn = e.target.closest(".lightbox-card-link");
    if (cardBtn) {
      e.preventDefault();
      var cardRow = findRowByNum(cardBtn.getAttribute("data-rownum"));
      if (cardRow && !cardBtn.classList.contains("is-busy")) {
        cardBtn.classList.add("is-busy");
        var cardBtnOriginalText = cardBtn.textContent;
        cardBtn.textContent = "Generating…";
        renderTradingCard(cardRow).then(function (canvas) {
          downloadCanvasAsPng(canvas, slugify(cardRow.song || "video") + "-card.png");
        }).catch(function (err) {
          console.error("Card generation failed:", err);
        }).finally(function () {
          cardBtn.classList.remove("is-busy");
          cardBtn.textContent = cardBtnOriginalText;
        });
      }
      return;
    }
    var voteBtn = e.target.closest(".lightbox-vote-btn");
    if (voteBtn) {
      voteForRowNum(voteBtn.getAttribute("data-rownum"), voteBtn);
      return;
    }
    var playlistBtn = e.target.closest(".lightbox-playlist-btn");
    if (playlistBtn) {
      openAddToPlaylistPopover(playlistBtn.getAttribute("data-rownum"), playlistBtn);
      return;
    }
    var relBtn = e.target.closest(".related-btn");
    if (relBtn) {
      var row = findRowByNum(relBtn.getAttribute("data-row"));
      if (row) openLightbox(row);
    }
    var requestBtn = e.target.closest("#profileRequestBtn");
    if (requestBtn) {
      var requestedProfile = profilesCache.filter(function (p) { return p.uid === requestBtn.getAttribute("data-uid"); })[0];
      if (requestedProfile) sendCollabRequest(requestedProfile);
      return;
    }
    if (e.target.closest("#profileVerifyBtn")) {
      var ownProfile = profilesCache.filter(function (p) { return p.uid === currentUser.uid; })[0];
      if (ownProfile) sendVerificationRequest(ownProfile);
      return;
    }
    if (e.target.closest("#profileViewIncomingBtn")) {
      dismissTopModal();
      showProfileRequestsView();
      loadCollabRequests();
    }
    var messageBtn = e.target.closest("[data-message-uid]");
    if (messageBtn) {
      openDmThread(messageBtn.getAttribute("data-message-uid"), messageBtn.getAttribute("data-message-name"));
      return;
    }
    var rescindBtn = e.target.closest('[data-request-action="rescind"]');
    if (rescindBtn) {
      var rescindProfile = profilesCache.filter(function (p) { return p.uid === state.lightboxProfileUid; })[0];
      rescindCollabRequest(rescindBtn.getAttribute("data-id"), function () {
        if (rescindProfile) renderProfileRequestArea(rescindProfile, null);
      });
      return;
    }
    if (e.target.closest("#commentSignInBtn")) {
      auth.signInWithPopup(googleProvider).catch(function (err) {
        console.error("Sign-in failed:", err);
      });
      return;
    }
    var commentDeleteBtn = e.target.closest(".comment-delete-btn");
    if (commentDeleteBtn) {
      if (!window.confirm("Delete this comment?")) return;
      var lbDeleteCommentId = commentDeleteBtn.getAttribute("data-commentid");
      db.collection("comments").doc(lbDeleteCommentId).delete().then(function () {
        logAdminAction("delete-comment", "comment " + lbDeleteCommentId);
      }).catch(function (err) {
        console.error("Deleting comment failed:", err);
        alert("Couldn't delete that comment -- please try again.");
      });
      return;
    }
    var commentRestrictBtn = e.target.closest("[data-mod-restrict-uid]");
    if (commentRestrictBtn) {
      var commentRestrictUid = commentRestrictBtn.getAttribute("data-mod-restrict-uid");
      setMemberRestricted(commentRestrictUid, commentRestrictBtn.getAttribute("data-mod-name"), !msgBoardMutedSet[commentRestrictUid]);
      return;
    }
    var commentBanBtn = e.target.closest("[data-mod-ban-uid]");
    if (commentBanBtn) {
      var commentBanUid = commentBanBtn.getAttribute("data-mod-ban-uid");
      setMemberBanned(commentBanUid, commentBanBtn.getAttribute("data-mod-name"), !msgBoardBannedSet[commentBanUid]);
    }
  });

  els.lightbox.addEventListener("submit", function (e) {
    var form = e.target.closest("#commentForm");
    if (!form) return;
    e.preventDefault();
    if (!currentUser) return;
    var input = document.getElementById("commentInput");
    var text = input.value.trim();
    if (!text) return;
    var btn = form.querySelector("button");
    btn.disabled = true;
    db.collection("comments").add({
      rowNum: form.getAttribute("data-rownum"),
      text: text,
      authorUid: currentUser.uid,
      authorName: currentUser.displayName || currentUser.email || "Anonymous",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () {
      input.value = "";
    }).catch(function (err) {
      console.error("Posting comment failed:", err);
      alert("Couldn't post that comment -- please try again.");
    }).finally(function () {
      btn.disabled = false;
    });
  });

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    // Escape's native job is exiting fullscreen -- when that's actually
    // in effect (TV Mode's own fullscreen), don't ALSO treat this same
    // keypress as "close the modal underneath it." Confirmed live:
    // without this guard, one Escape press exited fullscreen AND closed
    // TV Mode entirely (dismissTopModal() -> history.back(), losing the
    // #tv hash) in the same keystroke -- a second, separate Escape press
    // is what should close the modal, same as it always has.
    if (document.fullscreenElement) return;
    var anyOpen = !els.lightbox.hidden || !els.tvModal.hidden || !els.submitModal.hidden || !els.submitThanksModal.hidden ||
      !els.profileThanksModal.hidden ||
      !els.settingsModal.hidden ||
      !els.usernameModal.hidden ||
      !els.voteModal.hidden ||
      !els.dmModal.hidden ||
      !els.recentModal.hidden || !els.podcastModal.hidden ||
      !els.adminModal.hidden || !els.suggestEditModal.hidden || !els.blogEditorPage.hidden ||
      els.headerLinks.classList.contains("is-open");
    if (anyOpen) dismissTopModal();
    if (!els.msgBoardPanel.hidden) closeMsgBoard();
  });

  document.addEventListener("click", function (e) {
    var tip = e.target.closest ? e.target.closest(".info-tip") : null;
    document.querySelectorAll(".info-tip.is-open").forEach(function (el) {
      if (el !== tip) el.classList.remove("is-open");
    });
    if (tip) tip.classList.toggle("is-open");
  });

  // Reddit-style thumb-left/description-right card (see resultCardHtml()
  // above) -- reused here for the Search view's own results instead of the
  // old compact entry-row list, plus the extras that view needs: a "New"
  // badge, the category tag, and the Instagram link.
  function renderEntry(row) {
    var sub = [];
    if (state.view !== "artist" && row.artist) sub.push(escapeHtml(row.artist));
    if (state.view !== "director" && row.director) sub.push("Dir. " + escapeHtml(row.director));
    if (row.year) sub.push(escapeHtml(row.year));

    var links = "";
    if (row.mvg) {
      links += '<a class="icon-btn" href="' + escapeHtml(row.mvg) + '" target="_blank" rel="noopener noreferrer" title="View on Instagram" aria-label="View on Instagram">' + ICON_INSTAGRAM + "</a>";
    }

    var newBadge = state.recentSet[row.rowNum] ? '<span class="new-badge">New</span>' : "";
    var thumbAlt = escapeHtml((row.song || "Untitled") + (row.artist ? " — " + row.artist : ""));
    var thumb = videoThumbImgHtml(row, thumbAlt);
    var desc = resultDescription(row);

    return (
      '<li class="result-card" data-row="' + escapeHtml(row.rowNum) + '" role="button" tabindex="0" aria-haspopup="dialog">' +
      '<div class="result-card-thumb">' + thumb + thumbAddBtnHtml(row.rowNum) + thumbSelectCheckboxHtml(row.rowNum) + "</div>" +
      '<div class="result-card-info">' +
      '<div class="result-card-song">' + escapeHtml(row.song || "(untitled)") + newBadge + "</div>" +
      (sub.length ? '<div class="result-card-artist">' + sub.join(" &middot; ") + "</div>" : "") +
      (desc ? '<p class="result-card-desc">' + escapeHtml(desc) + "</p>" : "") +
      (row.category || links ? '<div class="result-card-meta">' +
        (row.category ? '<span class="tag ' + categoryTagClass(row.category) + '">' + escapeHtml(row.category) + "</span>" : "") +
        (links ? '<span class="entry-links">' + links + "</span>" : "") +
        "</div>" : "") +
      "</div>" +
      "</li>"
    );
  }

  function groupBy(rows, keyFn) {
    var groups = {};
    rows.forEach(function (row) {
      var key = keyFn(row) || "Unknown";
      if (!groups[key]) groups[key] = [];
      groups[key].push(row);
    });
    return groups;
  }

  function sortedKeys(groups) {
    return Object.keys(groups).sort(function (a, b) {
      return a.localeCompare(b, undefined, { sensitivity: "base" });
    });
  }

  function sortByJumpLetter(keys) {
    return keys.slice().sort(function (a, b) {
      var ia = JUMP_LETTERS.indexOf(a);
      var ib = JUMP_LETTERS.indexOf(b);
      if (ia === -1) ia = 999;
      if (ib === -1) ib = 999;
      return ia - ib;
    });
  }

  function sortByField(rows, field) {
    return rows.slice().sort(function (a, b) {
      return (a[field] || "").localeCompare(b[field] || "", undefined, { sensitivity: "base" });
    });
  }

  function renderGroupSection(id, heading, rows) {
    return (
      '<section class="group" id="' + id + '">' +
      '<h2 class="group-heading">' + escapeHtml(heading) +
      '<span class="group-count">' + rows.length + (rows.length === 1 ? " entry" : " entries") + "</span></h2>" +
      '<ul class="result-list">' + rows.map(renderEntry).join("") + "</ul>" +
      "</section>"
    );
  }

  var renderToken = 0;
  var CHUNK_ENTRY_BUDGET = 150;

  function renderSectionsChunked(sections, startIndex, myToken) {
    if (myToken !== renderToken) return;
    var html = "";
    var budget = CHUNK_ENTRY_BUDGET;
    var i = startIndex;
    while (i < sections.length && budget > 0) {
      var section = sections[i];
      html += renderGroupSection(section.id, section.heading, section.rows);
      budget -= section.rows.length;
      i++;
    }
    if (html) els.results.insertAdjacentHTML("beforeend", html);
    if (i < sections.length) {
      requestAnimationFrame(function () { renderSectionsChunked(sections, i, myToken); });
    }
  }

  function render(sync) {
    moveVideoPairHome();
    refreshTVPoolIfActive();
    // On mobile, Featured sits between the search box and the results list,
    // so while actively typing (results often obscured further by the
    // on-screen keyboard) it just pushes the results the user is looking
    // for further down. Hidden via CSS (see styles.css) while searching.
    document.body.classList.toggle("is-searching", !!state.query);
    var myToken = ++renderToken;

    var baseFiltered = state.rows.filter(matchesBaseFilters);
    var availableLetters = {};
    baseFiltered.forEach(function (row) {
      availableLetters[letterBucket(viewFieldFor(row))] = true;
    });
    renderJumpNav(availableLetters);

    // Rendering all ~12,000+ rows up front is the single biggest cost on first
    // load. Nothing is filtered/searched/letter-jumped yet, so there's nothing
    // useful to show anyway — skip the render entirely until the user acts.
    // TV Mode is unaffected: it reads state.rows directly, not this DOM.
    if (!state.query && !hasActiveFilters()) {
      els.results.innerHTML = '<div class="empty-state">' + escapeHtml(categoryBreakdownText(state.rows)) + "</div>";
      els.jumpBottom.hidden = true;
      return;
    }

    var filtered = state.activeLetter ? baseFiltered.filter(matchesLetter) : baseFiltered;

    if (!filtered.length) {
      if (hasActiveFilters()) {
        els.results.innerHTML = '<div class="empty-state">Nothing turned up' +
          (state.query ? ' for "' + escapeHtml(state.query) + '"' : "") + ' with those filters on.<br>' +
          '<button type="button" class="clear-filters-btn">Clear filters</button></div>';
      } else {
        els.results.innerHTML = '<div class="empty-state">Nothing turned up. Double-check the spelling, or try just the artist or song on its own.</div>';
      }
      els.jumpBottom.hidden = true;
      return;
    }

    els.jumpBottom.hidden = false;

    var groupIdCounter = 0;
    var sections;

    if (state.view === "song") {
      var byLetter = groupBy(filtered, function (r) { return letterBucket(r.song); });
      var keys = sortByJumpLetter(Object.keys(byLetter));
      sections = keys.map(function (key) {
        return { id: "grp-" + groupIdCounter++, heading: key, rows: sortByField(byLetter[key], "song") };
      });
    } else {
      var keyFn = state.view === "director" ? function (r) { return r.director; } : function (r) { return r.artist; };
      var groups = groupBy(filtered, keyFn);
      var names = sortedKeys(groups);
      sections = names.map(function (name) {
        return { id: "grp-" + groupIdCounter++, heading: name, rows: sortByField(groups[name], "song") };
      });
    }

    els.results.innerHTML = "";

    if (sync) {
      var html = sections.map(function (s) { return renderGroupSection(s.id, s.heading, s.rows); }).join("");
      els.results.innerHTML = html;
    } else {
      renderSectionsChunked(sections, 0, myToken);
    }
  }

  function renderJumpNav(availableLetters) {
    var html = JUMP_LETTERS.filter(function (letter) {
      return availableLetters.hasOwnProperty(letter);
    }).map(function (letter) {
      var active = state.activeLetter === letter;
      return '<button class="jump-btn' + (active ? " active" : "") + '" data-letter="' + letter + '">' + letter + "</button>";
    }).join("");
    els.jumpTop.innerHTML = html;
    els.jumpBottom.innerHTML = html;
  }

  function onJumpClick(e) {
    var btn = e.target.closest(".jump-btn");
    if (!btn || btn.disabled) return;
    var letter = btn.getAttribute("data-letter");
    state.activeLetter = state.activeLetter === letter ? null : letter;
    render();
  }

  els.jumpTop.addEventListener("click", onJumpClick);
  els.jumpBottom.addEventListener("click", onJumpClick);

  var RESULTS_VIEW_KEY = "mvg-results-view";

  function applyResultsViewMode(mode) {
    var grid = mode === "grid";
    els.results.classList.toggle("view-grid", grid);
    els.resultsViewListBtn.classList.toggle("active", !grid);
    els.resultsViewListBtn.setAttribute("aria-pressed", String(!grid));
    els.resultsViewGridBtn.classList.toggle("active", grid);
    els.resultsViewGridBtn.setAttribute("aria-pressed", String(grid));
  }

  applyResultsViewMode(localStorage.getItem(RESULTS_VIEW_KEY) === "grid" ? "grid" : "list");

  els.resultsViewListBtn.addEventListener("click", function () {
    localStorage.setItem(RESULTS_VIEW_KEY, "list");
    applyResultsViewMode("list");
  });

  els.resultsViewGridBtn.addEventListener("click", function () {
    localStorage.setItem(RESULTS_VIEW_KEY, "grid");
    applyResultsViewMode("grid");
  });

  function handleEntryActivate(rowEl) {
    var li = rowEl.closest(".result-card");
    if (!li) return;
    var rowNum = li.getAttribute("data-row");
    var row = findRowByNum(rowNum);
    if (row) openLightbox(row);
  }

  els.results.addEventListener("click", function (e) {
    if (handleThumbAddBtnClick(e)) return;
    // The checkbox handles its own click/toggle natively -- its own
    // "change" listener (setupSearchSelection() below) does the actual
    // selection-state work. Without this guard, the click would also
    // bubble into handleEntryActivate() below and open the lightbox
    // behind whatever the checkbox just did.
    if (e.target.closest(".thumb-select-checkbox")) return;
    if (e.target.closest(".clear-filters-btn")) {
      clearAllFilters();
      render();
      return;
    }
    if (e.target.closest("a")) return;
    var row = e.target.closest(".result-card");
    if (row) handleEntryActivate(row);
  });

  els.results.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    // The + button and the checkbox both handle their own Enter/Space
    // activation natively (real focusable elements nested inside
    // .result-card for positioning) -- without this guard, the keydown
    // here would ALSO fire handleEntryActivate() on the same keypress,
    // opening the lightbox behind whichever one the keypress was for.
    if (e.target.closest(".thumb-add-btn") || e.target.closest(".thumb-select-checkbox")) return;
    var row = e.target.closest(".result-card");
    if (row) {
      e.preventDefault();
      handleEntryActivate(row);
    }
  });

  // ---- Search bulk selection --------------------------------------------
  // Checkboxes on Search result thumbnails (thumbSelectCheckboxHtml(),
  // added in renderEntry()) feed state.searchSelection, a Set of rowNums.
  // The Selection bar (#searchSelectionBar) appears once 1+ is checked,
  // offering bulk actions.

  function updateSearchSelectionBar() {
    var n = state.searchSelection.size;
    // Selections persist across a search refinement (see thumbSelectCheckboxHtml
    // above) but shouldn't keep showing the bar once you've navigated away from
    // Search entirely -- #results itself has no view-gating CSS on desktop (the
    // full catalog sits below the homepage strips even on Home), so "are we
    // actually searching" has to be read from the view state / query, not from
    // #results' own visibility.
    var inSearch = document.body.classList.contains("desktop-view-search") || document.body.classList.contains("mobile-view-search") || !!state.query;
    els.searchSelectionBar.hidden = n === 0 || !inSearch;
    els.searchSelectionCount.textContent = n + (n === 1 ? " selected" : " selected");
    els.searchSelectionBulkEditBtn.hidden = !adminUiActive();
    els.searchSelectionBulkDeleteBtn.hidden = !adminUiActive();
  }

  function clearSearchSelection() {
    state.searchSelection.clear();
    Array.prototype.forEach.call(els.results.querySelectorAll(".thumb-select-checkbox"), function (cb) {
      cb.checked = false;
    });
    updateSearchSelectionBar();
  }

  els.results.addEventListener("change", function (e) {
    var cb = e.target.closest(".thumb-select-checkbox");
    if (!cb) return;
    var rowNum = cb.getAttribute("data-select-rownum");
    if (cb.checked) state.searchSelection.add(rowNum);
    else state.searchSelection.delete(rowNum);
    updateSearchSelectionBar();
  });

  // "Currently rendered only" -- exactly the checkboxes that exist in the
  // DOM right now, not every row matching the search across scroll/chunks
  // not yet rendered (see renderSectionsChunked()).
  els.searchSelectAllBtn.addEventListener("click", function () {
    Array.prototype.forEach.call(els.results.querySelectorAll(".thumb-select-checkbox"), function (cb) {
      cb.checked = true;
      state.searchSelection.add(cb.getAttribute("data-select-rownum"));
    });
    updateSearchSelectionBar();
  });

  els.searchSelectClearBtn.addEventListener("click", clearSearchSelection);

  function closeSearchSelectionMenu() {
    els.searchSelectionMenu.hidden = true;
    els.searchSelectionActionsBtn.setAttribute("aria-expanded", "false");
  }

  els.searchSelectionActionsBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    var willOpen = els.searchSelectionMenu.hidden;
    if (willOpen) {
      els.searchSelectionMenu.hidden = false;
      els.searchSelectionActionsBtn.setAttribute("aria-expanded", "true");
    } else {
      closeSearchSelectionMenu();
    }
  });

  document.addEventListener("click", function (e) {
    if (els.searchSelectionMenu.hidden) return;
    if (e.target.closest("#searchSelectionActionsBtn") || e.target.closest("#searchSelectionMenu")) return;
    closeSearchSelectionMenu();
  });

  // Favorites/playlists mutations below are all localStorage-first
  // (instant, work signed out), same as their single-row equivalents --
  // one pushToFirestore() at the end per action, not one per row.
  els.searchSelectionFavBtn.addEventListener("click", function () {
    var rowNums = Array.from(state.searchSelection);
    var favs = loadFavorites();
    var changed = false;
    rowNums.forEach(function (n) {
      if (favs.indexOf(n) === -1) { favs.push(n); changed = true; }
    });
    if (changed) { saveFavorites(favs); pushToFirestore(); renderFavoritesStrip(state.rows); }
    closeSearchSelectionMenu();
    clearSearchSelection();
  });

  els.searchSelectionAddPlaylistBtn.addEventListener("click", function () {
    var rowNums = Array.from(state.searchSelection);
    closeSearchSelectionMenu();
    openAddToPlaylistPopoverBulk(rowNums, els.searchSelectionAddPlaylistBtn);
  });

  els.searchSelectionSaveNewBtn.addEventListener("click", function () {
    var rowNums = Array.from(state.searchSelection);
    closeSearchSelectionMenu();
    var name = window.prompt("Save these " + rowNums.length + " selected as a playlist named:");
    if (name === null) return;
    createPlaylist(name, rowNums);
    refreshPlaylistUIAfterChange();
    clearSearchSelection();
  });

  els.searchSelectionPlayBtn.addEventListener("click", function () {
    var rowNums = Array.from(state.searchSelection);
    closeSearchSelectionMenu();
    openPlaylistPlayer({ id: null, name: "Selected videos", rowNums: rowNums });
    clearSearchSelection();
  });

  // ---- Admin bulk edit ---------------------------------------------------
  // Deliberately scoped to just the four boolean flags (tri-state: leave
  // unchanged / on / off) plus adding one genre -- the full admin edit
  // form has ~18 free-text fields, most of which aren't safe to apply
  // identically across many different rows at once. Writes a MINIMAL
  // per-row merge doc (only the fields actually changed, via
  // FieldValue.arrayUnion() for the genre so no per-row read is needed
  // first) -- unlike the single-entry edit form's full-field overwrite,
  // this never touches anything not explicitly set here.
  var BULK_EDIT_FLAGS = [
    { key: "feature", label: "Featured" },
    { key: "spotlight", label: "Spotlight" },
    { key: "sponsored", label: "Sponsored" },
    { key: "backdoor", label: "Backdoor" }
  ];

  function openBulkEditModal() {
    var n = state.searchSelection.size;
    els.bulkEditTitle.textContent = "Bulk Edit " + n + (n === 1 ? " entry" : " entries");
    els.bulkEditFlags.innerHTML = BULK_EDIT_FLAGS.map(function (f) {
      return '<div class="bulk-edit-flag-row"><span>' + escapeHtml(f.label) + "</span>" +
        '<select data-flag="' + f.key + '">' +
        '<option value="">Don\'t change</option>' +
        '<option value="on">Turn on</option>' +
        '<option value="off">Turn off</option>' +
        "</select></div>";
    }).join("");
    els.bulkEditGenre.value = "";
    els.bulkEditStatus.hidden = true;
    els.bulkEditSaveBtn.disabled = false;
    els.bulkEditModal.hidden = false;
    lockBodyScroll();
    pushModalHistory();
  }

  function closeBulkEditModal() {
    if (els.bulkEditModal.hidden) return;
    els.bulkEditModal.hidden = true;
    unlockBodyScroll();
  }

  els.searchSelectionBulkEditBtn.addEventListener("click", function () {
    closeSearchSelectionMenu();
    openBulkEditModal();
  });

  els.bulkEditCancelBtn.addEventListener("click", dismissTopModal);
  els.bulkEditModal.addEventListener("click", function (e) {
    if (e.target.closest(".lightbox-close") || e.target.closest(".lightbox-backdrop")) dismissTopModal();
  });

  els.bulkEditSaveBtn.addEventListener("click", function () {
    var rowNums = Array.from(state.searchSelection);
    if (!rowNums.length) return;

    var flagChanges = {};
    Array.prototype.forEach.call(els.bulkEditFlags.querySelectorAll("select"), function (sel) {
      var v = sel.value;
      if (v) flagChanges[sel.getAttribute("data-flag")] = v === "on";
    });
    var genre = els.bulkEditGenre.value.trim();

    if (!Object.keys(flagChanges).length && !genre) {
      els.bulkEditStatus.textContent = "Nothing to change -- pick a flag or a genre first.";
      els.bulkEditStatus.hidden = false;
      return;
    }

    els.bulkEditSaveBtn.disabled = true;
    els.bulkEditStatus.textContent = "Saving to " + rowNums.length + " entries…";
    els.bulkEditStatus.hidden = false;

    var doc = {};
    Object.keys(flagChanges).forEach(function (k) { doc[k] = flagChanges[k]; });
    if (genre) doc.genres = firebase.firestore.FieldValue.arrayUnion(genre);

    var chunks = [];
    for (var i = 0; i < rowNums.length; i += BULK_BATCH_SIZE) chunks.push(rowNums.slice(i, i + BULK_BATCH_SIZE));
    var chain = Promise.resolve();
    chunks.forEach(function (chunk) {
      chain = chain.then(function () {
        var batch = db.batch();
        chunk.forEach(function (rowNum) { batch.set(db.collection("videos").doc(rowNum), doc, { merge: true }); });
        return batch.commit();
      });
    });

    chain.then(function () {
      // Reflect the change in the local catalog immediately, same fields
      // only -- no need to re-fetch every row just to show the flags/
      // genre update in Search results right away.
      var rowNumSet = {};
      rowNums.forEach(function (n) { rowNumSet[n] = true; });
      state.rows.forEach(function (r) {
        if (!rowNumSet[r.rowNum]) return;
        Object.keys(flagChanges).forEach(function (k) { r[k] = flagChanges[k]; });
        if (genre && (r.genres || []).indexOf(genre) === -1) r.genres = (r.genres || []).concat([genre]);
      });
      saveCache(state.rows);
      render();
      return publishSnapshot();
    }).then(function (result) {
      els.bulkEditStatus.textContent = "Saved and published " + result.count + " entries to the live site.";
      clearSearchSelection();
      setTimeout(dismissTopModal, 1200);
    }).catch(function (err) {
      console.error("Bulk edit failed:", err);
      els.bulkEditStatus.textContent = "Something went wrong: " + err.message;
      els.bulkEditSaveBtn.disabled = false;
    });
  });

  // ---- Admin bulk delete --------------------------------------------------
  els.searchSelectionBulkDeleteBtn.addEventListener("click", function () {
    var rowNums = Array.from(state.searchSelection);
    if (!rowNums.length) return;
    closeSearchSelectionMenu();
    if (!window.confirm("Delete " + rowNums.length + " entries? This can't be undone.")) return;

    var chunks = [];
    for (var i = 0; i < rowNums.length; i += BULK_BATCH_SIZE) chunks.push(rowNums.slice(i, i + BULK_BATCH_SIZE));
    var chain = Promise.resolve();
    chunks.forEach(function (chunk) {
      chain = chain.then(function () {
        var batch = db.batch();
        chunk.forEach(function (rowNum) { batch.delete(db.collection("videos").doc(rowNum)); });
        return batch.commit();
      });
    });

    chain.then(function () {
      var rowNumSet = {};
      rowNums.forEach(function (n) { rowNumSet[n] = true; });
      state.rows = state.rows.filter(function (r) { return !rowNumSet[r.rowNum]; });
      rowNums.forEach(function (n) { removeAdminRowLocal(n); });
      saveCache(state.rows);
      buildCategoryChips(state.rows);
      updateCategoryChipsActive();
      buildYearOptions(state.rows);
      els.yearFilter.value = state.year;
      buildGenreOptions(state.rows);
      els.genreFilter.value = state.genre;
      buildCountryOptions(state.rows);
      els.countryFilter.value = state.country;
      updateSubtitleStats(state.rows);
      state.recentSet = computeRecentSet(state.rows);
      renderLatestStrip(state.rows);
      renderFeaturedStrip(state.rows);
      renderRecentList(state.rows);
      renderFavoritesStrip(state.rows);
      renderSpotlightSidebar(state.rows);
      renderExtraPicksSections(state.rows);
      renderDiscoverSection(state.rows);
      render();
      clearSearchSelection();
      return publishSnapshot();
    }).catch(function (err) {
      console.error("Bulk delete failed:", err);
      alert("Something went wrong deleting those entries: " + err.message);
    });
  });

  function setActiveTab(view) {
    state.view = view;
    state.activeLetter = null;
    els.tabs.forEach(function (t) {
      var active = t.getAttribute("data-view") === view;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  els.tabs.forEach(function (tab) {
    tab.addEventListener("click", function () {
      var view = tab.getAttribute("data-view");
      setActiveTab(view);
      saveLastTabPref(view);
      render();
    });
  });

  // Sync the tab buttons' active/aria state to the restored view -- the
  // HTML hardcodes "By Director" as active by default.
  setActiveTab(state.view);

  function applyDeepLinkFromHash() {
    // Matches both the current #<song-slug>-<rowNum> format and the old
    // #row-<rowNum> links already out in the wild (shared before this
    // existed, or baked into the SEO hub pages) -- the slug is cosmetic,
    // only the trailing digits (rowNum) are ever actually looked up, so
    // any prefix before the last hyphen works. Explicitly not #favs-<uid>
    // or #profile-<slug>-<uid> (their own formats, checked separately) --
    // excluded up front rather than relying on a Firebase UID never
    // happening to end in "-<digits>".
    if (/^#(favs|profile)-/.test(location.hash)) return;
    var m = location.hash.match(/^#(?:.*-)?(\d+)$/);
    if (!m || !state.rows.length) return;
    var rowNum = decodeURIComponent(m[1]);
    // finishLoad() (and therefore this) can run twice in quick succession --
    // once for a cached snapshot, again once the network fetch wins the race
    // (see fetchData()) -- and openLightbox() isn't idempotent: it calls
    // lockBodyScroll() unconditionally every time. Without this guard, the
    // second call re-locks scroll with no matching second close, leaving the
    // page unscrollable forever after the lightbox is closed. Comparing
    // against the already-open row (rather than remembering the hash) still
    // lets a genuine reopen of the same video later work normally, since
    // closing always clears state.lightboxRowNum first.
    if (state.lightboxRowNum === rowNum) return;
    var row = findRowByNum(rowNum);
    if (!row) return;
    openLightbox(row);
  }

  window.addEventListener("hashchange", applyDeepLinkFromHash);

  // #favs-<uid> (shareFavoritesBtn's link format) opens someone else's
  // public favorites list read-only -- same convention as #row-N, just a
  // different prefix so the two never collide.
  function applyFavoritesShareFromHash() {
    var m = location.hash.match(/^#favs-(.+)$/);
    if (!m || !state.rows.length) return;
    renderSharedFavorites(decodeURIComponent(m[1]));
  }

  window.addEventListener("hashchange", applyFavoritesShareFromHash);

  // #profile-<slug>-<uid> (profileHash()'s format). Firebase UIDs never
  // contain a hyphen, so the trailing run of non-hyphen characters is
  // always exactly the uid regardless of what's in the (cosmetic) slug
  // before it. Profiles are a members-only directory (see loadAllProfiles()
  // -- profiles/{uid} requires request.auth != null), so this is a no-op
  // while signed out rather than trying to show a sign-in prompt from deep
  // inside hash-routing.
  function applyProfileDeepLinkFromHash() {
    var m = location.hash.match(/^#profile-.+-([^-]+)$/);
    if (!m || !currentUser) return;
    var uid = decodeURIComponent(m[1]);
    var openIfFound = function () {
      var profile = profilesCache.filter(function (p) { return p.uid === uid; })[0];
      if (profile) openProfileLightbox(profile);
    };
    if (profilesCache.length) openIfFound();
    else loadAllProfiles().then(openIfFound);
  }

  window.addEventListener("hashchange", applyProfileDeepLinkFromHash);

  // #tv opens TV Mode fresh (armed with a random pick from whatever
  // filters are already selected, same as the sidebar/bottom-nav entry
  // points); #tv-channel goes straight to the shared live channel -- see
  // the matching writes in openTVModal()/tuneChannelMode().
  function applyTVDeepLinkFromHash() {
    if (!state.rows.length) return;
    if (location.hash === "#tv-channel") {
      openTVModal();
      state.tvActiveTab = "channel";
      updateTVFilterTabUI();
      tuneChannelMode();
    } else if (location.hash === "#tv") {
      openTVModalFresh();
    }
  }

  window.addEventListener("hashchange", applyTVDeepLinkFromHash);

  var searchTimer = null;
  els.search.addEventListener("input", function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.query = els.search.value.trim();
      if (state.query) state.activeLetter = null;
      els.topBarSearchInput.value = state.query; // keep the desktop search bar in sync
      els.topBarSearchClear.hidden = !state.query;
      render();
    }, 120);
  });

  els.search.addEventListener("keydown", function (e) {
    if (e.key !== "Enter") return;
    e.preventDefault();
    els.search.blur(); // dismisses the on-screen keyboard on mobile
    scrollBelowStickyHeader(els.results);
  });

  els.signInBtn.addEventListener("click", function () {
    auth.signInWithPopup(googleProvider).catch(function (err) {
      console.error("Sign-in failed:", err);
    });
  });

  els.topBarSignInBtn.addEventListener("click", function () {
    auth.signInWithPopup(googleProvider).catch(function (err) {
      console.error("Sign-in failed:", err);
    });
  });

  els.signOutBtn.addEventListener("click", function () {
    auth.signOut();
  });
  els.settingsSignOutBtn.addEventListener("click", function () {
    auth.signOut();
    closeSettingsModal();
  });

  // ---- First-visit welcome gate --------------------------------------------
  // Shown once per browser to a signed-out visitor -- see the HTML comment
  // above #welcomeGate for the full reasoning. `welcomeGateChecked` makes
  // sure this only gets decided on auth's FIRST callback, not on every
  // later change (e.g. someone signing out mid-session shouldn't suddenly
  // get the gate back).
  var WELCOME_SEEN_KEY = "mvg-welcome-seen";
  var welcomeGateChecked = false;

  function dismissWelcomeGate() {
    els.welcomeGate.hidden = true;
    try { localStorage.setItem(WELCOME_SEEN_KEY, "1"); } catch (e) {}
  }

  // Second step, shown after Sign in/Guest rather than alongside it -- one
  // decision at a time. Optional/skippable either way; only ever feeds
  // Discover's weighting (see sampleDiscoverRows()), never a hard filter.
  function showWelcomeGenreStep() {
    els.welcomeGateMainStage.hidden = true;
    renderGenrePickGrid(els.welcomeGenrePickGrid);
    els.welcomeGateGenreStage.hidden = false;
  }

  els.welcomeGoogleBtn.addEventListener("click", function () {
    auth.signInWithPopup(googleProvider).then(function () {
      showWelcomeGenreStep();
    }).catch(function (err) {
      console.error("Sign-in failed:", err);
    });
  });

  els.welcomeGuestBtn.addEventListener("click", showWelcomeGenreStep);
  els.welcomeGenreSkipBtn.addEventListener("click", dismissWelcomeGate);
  els.welcomeGenreContinueBtn.addEventListener("click", dismissWelcomeGate);
  bindGenrePickGrid(els.welcomeGenrePickGrid);
  bindGenrePickGrid(els.settingsGenrePickGrid);

  auth.onAuthStateChanged(function (user) {
    if (!welcomeGateChecked) {
      welcomeGateChecked = true;
      var alreadySeen = true;
      try { alreadySeen = !!localStorage.getItem(WELCOME_SEEN_KEY); } catch (e) {}
      if (!user && !alreadySeen) { els.welcomeGate.hidden = false; startWelcomeThumbField(); }
    }
    currentUser = user;
    // Auth state can resolve before or after the catalog/profiles finish
    // loading -- also called from the data-load chain (see fetchData())
    // to cover whichever order actually happens; harmless to call twice.
    applyProfileDeepLinkFromHash();
    els.signInBtn.hidden = !!user;
    els.topBarSignInBtn.hidden = !!user;
    els.headerAccount.hidden = !user;
    els.settingsAccountRow.hidden = !user;
    els.settingsAccountHint.textContent = user ? "Signed in as " + (user.displayName || user.email || "…") : "";
    if (user) {
      els.headerAvatar.src = user.photoURL || "";
      els.headerUserName.textContent = user.displayName || user.email || "";
      syncFromFirestore();
      captureMemberRecord(user);
      db.collection("admins").doc(user.uid).get().then(function (doc) {
        state.isAdmin = doc.exists;
        els.adminNormieRow.hidden = !state.isAdmin;
        applyAdminNormieToggle();
        els.openAdminBtn.hidden = !adminUiActive();
        els.topBarAdminBtn.hidden = !adminUiActive();
        els.sidebarThumbCheckBtn.hidden = !adminUiActive();
        els.sidebarMembersBtn.hidden = !adminUiActive();
        els.sidebarReportsBtn.hidden = !adminUiActive();
        els.sidebarActivityLogBtn.hidden = !adminUiActive();
        updateThumbCheckBadge();
        updateReportsBadge();
        if (state.isAdmin) applyAdminDeepLink();
        // Covers the case where the board was opened before this admin
        // check resolved -- openMsgBoard() itself only starts the mod
        // listeners when state.isAdmin is already true.
        if (state.isAdmin && !els.msgBoardPanel.hidden) startMsgBoardModListeners();
      }).catch(function (err) {
        console.error("Admin check failed:", err);
        state.isAdmin = false;
        els.adminNormieRow.hidden = true;
        els.openAdminBtn.hidden = true;
        els.topBarAdminBtn.hidden = true;
        els.sidebarThumbCheckBtn.hidden = true;
        els.sidebarMembersBtn.hidden = true;
        els.sidebarReportsBtn.hidden = true;
        els.sidebarActivityLogBtn.hidden = true;
      });
    } else {
      state.isAdmin = false;
      els.adminNormieRow.hidden = true;
      els.openAdminBtn.hidden = true;
      els.topBarAdminBtn.hidden = true;
      els.sidebarThumbCheckBtn.hidden = true;
      els.sidebarMembersBtn.hidden = true;
      els.sidebarReportsBtn.hidden = true;
      els.sidebarActivityLogBtn.hidden = true;
      showVoterName = false;
      currentUsername = null;
      usernamePromptShown = false;
    }
    watchMsgBoardOwnStatus();
    updateProfilesAuthUI();
    refreshNotificationBadge();
    if (walletPurchaseResult) openVoteModal();
  });

  fetchData();
  fetchTopAds();
  fetchBlogLatest();
  startSiteConfigListener();
})();
