import React, { useState, useCallback, useEffect } from 'react';
import { StyleSheet, View, ScrollView, TouchableOpacity, Text, Platform, Modal, TextInput, Alert, Linking } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import { ThemedText } from '@/components/themed-text';
import { getContactsByCircle, Contact } from '@/lib/contacts';
import { MAX_CUSTOM_CIRCLES, normalizeCircleName } from '@/lib/circles';
import { useCircles } from '@/hooks/useCircles';
import { CircleNameModal } from '@/components/social/circle-name-modal';
import { useRouter } from 'expo-router';
import { isPremiumEntitled } from '@/lib/subscription';
import { useContacts } from '@/hooks/useContacts';
import { useAuth } from '@/hooks/useAuth';
import { useFriendRequests, type FriendRequest } from '@/hooks/useFriendRequests';
import { useEvents } from '@/hooks/useEvents';
import { darkActionSheetStyle } from '@/components/ui/dark-action-sheet-style';
import { errorMessage } from '@/lib/errors';
import type { NearbyFriend } from '@/lib/trip-types';


// Small distinct accent per default circle so a multi-tagged contact's pills scan quickly at a
// glance. There's no broader circle-color system elsewhere to reuse — the vibe-picker palette
// in lib/onboarding-taste.ts/constants/preferences.ts colors taste "vibes" (Foodie, Culture,
// etc.), a completely different taxonomy from these circle names — so this is a lightweight,
// local-to-this-screen map. A Premium user's own circles take the next color by position
// (lib/circles.ts allows 5); any other stray/legacy tag falls back to a neutral gray.
const CIRCLE_TAG_COLORS: Record<string, string> = {
  'Family and Friends': '#10B981',
  'Relatives': '#F59E0B',
  'Work': '#8B5CF6',
};
const CUSTOM_CIRCLE_COLORS = ['#3B82F6', '#EC4899', '#14B8A6', '#F97316', '#84CC16'];
const DEFAULT_TAG_COLOR = '#64748B';
const circleTagColor = (tag: string, customCircles: string[]) => {
  if (CIRCLE_TAG_COLORS[tag]) return CIRCLE_TAG_COLORS[tag];
  const i = customCircles.indexOf(tag);
  return i >= 0 ? CUSTOM_CIRCLE_COLORS[i % CUSTOM_CIRCLE_COLORS.length] : DEFAULT_TAG_COLOR;
};

const formatShortDate = (iso?: string) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};

export default function SocialScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user } = useAuth();
  const { circles, customCircles, hidden: hiddenCircles, createCircle, renameCircle, deleteCircle } = useCircles();
  const CIRCLE_FILTERS = ['All', ...circles];
  const [activeCircle, setActiveCircle] = useState('All');
  // Creating ('') or renaming (the circle's current name) one of the user's own circles.
  const [circleNameTarget, setCircleNameTarget] = useState<string | null>(null);

  // The selected circle was deleted, renamed, or hidden because Premium lapsed.
  useEffect(() => {
    if (activeCircle !== 'All' && !circles.includes(activeCircle)) setActiveCircle('All');
  }, [circles, activeCircle]);
  const { contacts, setContacts, refreshContacts } = useContacts();
  const { sendFriendRequest, fetchIncomingRequests, fetchSentRequests, respondToFriendRequest } = useFriendRequests();
  const { getFriendsNearby } = useEvents();
  const [showInviteModal, setShowInviteModal] = useState(false);
  // 'invite' = existing invite-by-email flow (unlinked, unilateral, stays as-is). 'friend' =
  // new friend-request flow — only works for an email that already has an Odys.ai account,
  // requires the recipient to accept before either side gets a Contact document.
  const [addMode, setAddMode] = useState<'invite' | 'friend'>('invite');
  const [inviteEmail, setInviteEmail] = useState('');
  const [friendCircleTag, setFriendCircleTag] = useState(circles[0]);
  const [sendingFriendRequest, setSendingFriendRequest] = useState(false);
  const [selectedContact, setSelectedContact] = useState<Contact | null>(null);

  // Incoming/pending friend requests — this app's closest thing to a "notification" today
  // (see the Friend Requests section below): no real push infra, so discoverability comes
  // from polling and re-rendering a visible section/count. Deliberately re-polls on every
  // tab FOCUS (useFocusEffect), not just first mount (a plain useEffect) — tab screens stay
  // mounted in the background when you switch tabs, so a mount-only poll only ever saw a
  // request sent before this screen's very first visit. Live-reported: a request sent from
  // another device only showed up after force-quitting and reopening the app, since that was
  // the only thing that actually remounted this screen.
  const [incomingRequests, setIncomingRequests] = useState<FriendRequest[]>([]);
  const [sentRequests, setSentRequests] = useState<FriendRequest[]>([]);
  // The request currently being accepted — drives the circle-picker action sheet below,
  // reusing the same "Move Contact" sheet visual pattern as selectedContact does, but with
  // its own state since it picks a circle_tag for a FriendRequest, not an existing Contact.
  const [respondingRequest, setRespondingRequest] = useState<FriendRequest | null>(null);

  // "Discover nearby friends" — this tab's own subtitle claims it, but until now the only
  // wiring for GET /api/friends-nearby was trips.tsx, gated behind an open trip. Scoped here
  // to the user's home city with no date range ("right now"), not a specific trip's dates —
  // see docs/circles-feature-proposal.md gap #1. Empty until the user has a homebase (set at
  // onboarding, so this is effectively always populated for a real account) and at least one
  // contact who's pointed a Contact back at them with circle-sharing turned on (server-side,
  // see server.ts's /api/friends-nearby comment) — an empty result is normal, not an error.
  const [nearbyFriends, setNearbyFriends] = useState<NearbyFriend[]>([]);

  const refreshFriendRequests = async () => {
    try {
      const [incoming, sent] = await Promise.all([fetchIncomingRequests(), fetchSentRequests()]);
      setIncomingRequests(incoming);
      setSentRequests(sent);
    } catch (err) {
      console.warn('Failed to load friend requests', err);
    }
  };

  const refreshNearbyFriends = async () => {
    if (!user?.homebase) {
      setNearbyFriends([]);
      return;
    }
    // getFriendsNearby already swallows its own errors down to [] (see hooks/useEvents.tsx) —
    // a failed background discovery fetch shouldn't surface an alert on this tab.
    setNearbyFriends(await getFriendsNearby({ city: user.homebase }));
  };

  useFocusEffect(
    useCallback(() => {
      if (!user) return;
      refreshFriendRequests();
      refreshNearbyFriends();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user?._id, user?.id, user?.homebase])
  );

  const handleTapNearbyFriend = (friend: NearbyFriend) => {
    const visiting = friend.matches.find(m => m.type === 'visiting');
    const livesHere = friend.matches.some(m => m.type === 'lives_here');
    const detail = visiting?.startDate && visiting?.endDate
      ? `Visiting ${formatShortDate(visiting.startDate)} – ${formatShortDate(visiting.endDate)}`
      : (livesHere ? `Lives in ${user?.homebase || 'your home city'}` : 'Near you right now.');
    Alert.alert(friend.name, detail);
  };

  const handleNewCircle = () => {
    if (!isPremiumEntitled(user)) {
      Alert.alert(
        'Make your own circles with Premium',
        `Group people your way (book club, climbing, old classmates) with up to ${MAX_CUSTOM_CIRCLES} circles of your own, and share trips or free time with just them.`,
        [{ text: 'Not now', style: 'cancel' }, { text: 'See Premium', onPress: () => router.push('/subscription') }]
      );
      return;
    }
    if (customCircles.length >= MAX_CUSTOM_CIRCLES) {
      Alert.alert('Circle limit reached', `You can have up to ${MAX_CUSTOM_CIRCLES} circles of your own. Rename or delete one to make room.`);
      return;
    }
    setCircleNameTarget('');
  };

  const handleSaveCircleName = async (raw: string): Promise<string | null> => {
    const from = circleNameTarget;
    const name = normalizeCircleName(raw);
    if (!name) return 'Give the circle a name.';
    const result = from ? await renameCircle(from, name) : await createCircle(name);
    if (!result.ok) return result.message;
    setCircleNameTarget(null);
    setActiveCircle(name);
    return null;
  };

  const handleDeleteCircle = (name: string) => {
    Alert.alert(
      `Delete "${name}"?`,
      "The people in it stay in your Circles. Anything you shared only with this circle stops being shared with them.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            const result = await deleteCircle(name);
            if (!result.ok) Alert.alert('Could not delete the circle', result.message);
            else setActiveCircle('All');
          },
        },
      ]
    );
  };

  const displayedContacts = activeCircle === 'All' 
    ? contacts 
    : getContactsByCircle(contacts, activeCircle);

  const handleSendInvite = () => {
    if (!inviteEmail) return;
    // Persisted as a real (but "pending") Contact — not yet linked to an account. There's
    // no auto-linking today: if/when this email signs up, reconciling it to a real
    // contact_user_id is a deliberately separate, not-yet-built pass. Until then this
    // contact is visible but can't be invited to events (see the Trips tab).
    setContacts([...contacts, {
      id: `pending_${Date.now()}`,
      name: inviteEmail,
      email: inviteEmail,
      isAppUser: false,
      circleTags: [],
    }]);
    setInviteEmail('');
    setShowInviteModal(false);
  };

  // Toggle, not replace-on-select: Contact.circleTags is a string[] (lib/contacts.ts,
  // models/Contact.ts) and MOCK_CONTACTS already implies multi-tag is a legitimate shape, but
  // this used to always overwrite with a single-element array, making the UI behave like a
  // radio group despite the model being a set. A colleague who's also a genuine friend
  // couldn't be tagged both "Work" and "Family and Friends" — see gap #3 in
  // docs/circles-feature-proposal.md. The sheet stays open across taps now (see the Done
  // button below) so multiple circles can be picked in one visit; `selectedContact` is kept
  // in sync alongside `contacts` so the ✓ marks re-render immediately.
  const handleToggleContactCircle = (contactId: string, circle: string) => {
    const toggleTags = (tags: string[]) =>
      tags.includes(circle) ? tags.filter(t => t !== circle) : [...tags, circle];

    setContacts(contacts.map((c: Contact) =>
      c.id === contactId ? { ...c, circleTags: toggleTags(c.circleTags) } : c
    ));
    setSelectedContact(prev =>
      prev && prev.id === contactId ? { ...prev, circleTags: toggleTags(prev.circleTags) } : prev
    );
  };

  // Gap #5: the only action on a contact used to be re-circling — no way to actually stop
  // being connected to someone. DELETE /api/contacts/:id already exists and is scoped to
  // owner_user_id (server.ts:1065); hooks/useContacts.tsx's setContacts already calls it
  // whenever its old-vs-new array diff detects a contact dropped from local state, so
  // removing here is just producing that diff — no new API wiring needed. Irreversible, so
  // gated behind a native confirm (matches this app's existing Alert.alert usage elsewhere in
  // this file, e.g. the "Already sent" duplicate-request check).
  const handleRemoveContact = (contact: Contact) => {
    Alert.alert(
      contact.isAppUser ? 'Remove friend?' : 'Remove invite?',
      contact.isAppUser
        ? `${contact.name} will be removed from your Circles. This can't be undone — you'd need to send a new friend request to reconnect.`
        : `The pending invite to ${contact.email || contact.name} will be removed. You can invite them again later if you change your mind.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            setContacts(contacts.filter((c: Contact) => c.id !== contact.id));
            setSelectedContact(null);
          }
        }
      ]
    );
  };

  // Gap #4: a pending (invite-by-email) contact was a dead end after the initial invite — no
  // resend, no recovery path. There's no email-sending or invite-token infra anywhere in this
  // backend (confirmed: no nodemailer/sendgrid/etc. in server.ts, no /api/invites route), so a
  // real "resend the original email" isn't a prerequisite that's actually in place — this
  // opens the device's own mail client with the invite re-composed and the recipient
  // pre-filled, using Linking (already part of react-native core, no new dependency), so the
  // user can actually re-send something rather than staring at a static "Pending" label.
  const handleResendInvite = async (contact: Contact) => {
    if (!contact.email) {
      Alert.alert('No email on file', "This contact doesn't have an email address saved, so there's nothing to resend to.");
      return;
    }
    const subject = encodeURIComponent('Join me on Odys.ai');
    const body = encodeURIComponent(
      `Hey! I added you as a contact on Odys.ai so we can plan trips and catch up when we're in the same city. ` +
      `Grab the app and sign up with this email address (${contact.email}) so we're connected.`
    );
    try {
      await Linking.openURL(`mailto:${contact.email}?subject=${subject}&body=${body}`);
    } catch {
      Alert.alert('Could not open email', `No email app is set up on this device. Ask them to sign up with ${contact.email} to connect.`);
    }
  };

  const handleSendFriendRequest = async () => {
    if (!inviteEmail) return;
    // Client-side dedup check using fetchSentRequests's data — the server also blocks this
    // (400 "already have a pending friend request"), but catching it here avoids a round
    // trip and gives a clearer message than a generic error alert.
    const alreadyPending = sentRequests.some(r => (r.to_user_id?.email || '').toLowerCase() === inviteEmail.toLowerCase());
    if (alreadyPending) {
      Alert.alert('Already sent', "You already sent this person a friend request — waiting for them to accept.");
      return;
    }
    setSendingFriendRequest(true);
    try {
      await sendFriendRequest(inviteEmail, friendCircleTag);
      setInviteEmail('');
      setShowInviteModal(false);
      setAddMode('invite');
      await refreshFriendRequests();
      Alert.alert('Request sent', "They'll show up in your Circles once they accept.");
    } catch (err) {
      Alert.alert('Could not send request', errorMessage(err, 'Something went wrong.'));
    } finally {
      setSendingFriendRequest(false);
    }
  };

  const handleDeclineRequest = async (requestId: string) => {
    try {
      await respondToFriendRequest(requestId, 'declined');
      await refreshFriendRequests();
    } catch {
      Alert.alert('Error', 'Could not decline this request.');
    }
  };

  const handleConfirmAcceptCircle = async (circle: string) => {
    if (!respondingRequest) return;
    try {
      await respondToFriendRequest(respondingRequest._id, 'accepted', circle);
      setRespondingRequest(null);
      await Promise.all([refreshFriendRequests(), refreshContacts()]);
    } catch {
      Alert.alert('Error', 'Could not accept this request.');
    }
  };

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={[styles.scrollContent, { paddingTop: insets.top + 16 }]} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <View style={styles.headerTextContainer}>
            <ThemedText style={styles.title}>Your Circles</ThemedText>
            <ThemedText style={styles.subtitle}>Manage privacy and discover nearby friends.</ThemedText>
          </View>
          <TouchableOpacity style={styles.addButton} onPress={() => { setAddMode('invite'); setShowInviteModal(true); }}>
            <Text style={styles.addButtonText}>+</Text>
          </TouchableOpacity>
        </View>

        {/* Friend Requests — only rendered when there's something to act on. This plus the
            count badge is the closest thing to a "notification" this build has: no push
            infra, so discoverability relies on the badge being visible the moment this tab
            is opened. See the on-mount poll effect above. */}
        {incomingRequests.length > 0 && (
          <View style={styles.requestsSection}>
            <View style={styles.requestsBadgeRow}>
              <View style={styles.requestsBadge}>
                <Text style={styles.requestsBadgeText}>{incomingRequests.length}</Text>
              </View>
              <Text style={styles.requestsSectionTitle}>
                Friend Request{incomingRequests.length !== 1 ? 's' : ''}
              </Text>
            </View>
            {incomingRequests.map(request => (
              <View key={request._id} style={styles.requestCard}>
                <View style={styles.avatarPlaceholder}>
                  <Text style={styles.avatarText}>{(request.from_user_id?.full_name || request.from_user_id?.email || '?').charAt(0)}</Text>
                </View>
                <View style={styles.contactInfo}>
                  <Text style={styles.contactName}>{request.from_user_id?.full_name || request.from_user_id?.email}</Text>
                  {/* Name alone can't disambiguate two "Alex"es, or confirm you're accepting
                      the right person — show the email too, muted/secondary. Skipped when
                      full_name is absent since contactName above already fell back to
                      showing the email as the primary line. */}
                  {!!request.from_user_id?.full_name && !!request.from_user_id?.email && (
                    <Text style={styles.requestEmailText}>{request.from_user_id.email}</Text>
                  )}
                  <Text style={styles.inviteText}>wants to add you</Text>
                </View>
                <View style={styles.requestActions}>
                  <TouchableOpacity style={styles.acceptBtn} onPress={() => setRespondingRequest(request)}>
                    <Text style={styles.requestActionText}>Accept</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.declineBtn} onPress={() => handleDeclineRequest(request._id)}>
                    <Text style={styles.requestActionText}>Decline</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))}
          </View>
        )}

        {/* Nearby friends — GET /api/friends-nearby, scoped to the user's home city with no
            date range ("right now"), not a specific trip. Circle-scoped and sharer-driven:
            only shows someone if THEY put a Contact pointing back at you under a circle
            THEY'VE separately opted into sharing their homebase/trip with (see the copy fix
            in the Move Contact sheet below). Only rendered when there's a match, same
            convention as trips.tsx's own "Friends nearby" bubbles — an empty result is
            normal, not an error, so there's nothing useful to say in the empty case. */}
        {nearbyFriends.length > 0 && (
          <View style={styles.nearbySection}>
            <Text style={styles.nearbySectionTitle}>
              Near {(user?.homebase || 'you').split(',')[0].trim()} right now
            </Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.nearbyRow}>
              {nearbyFriends.map(friend => {
                const livesHere = friend.matches.some(m => m.type === 'lives_here');
                return (
                  <TouchableOpacity
                    key={friend.userId}
                    style={styles.nearbyCard}
                    activeOpacity={0.7}
                    onPress={() => handleTapNearbyFriend(friend)}
                  >
                    <Text style={styles.nearbyCardName}>{friend.name}</Text>
                    <Text style={styles.nearbyCardSub}>{livesHere ? 'Lives here' : 'Visiting'}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        )}

        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.pillScroller}>
          {CIRCLE_FILTERS.map(circle => (
            <TouchableOpacity 
              key={circle} 
              onPress={() => setActiveCircle(circle)}
              style={[styles.pill, activeCircle === circle && styles.activePill]}
            >
              <Text style={[styles.pillText, activeCircle === circle && styles.activePillText]}>
                {circle}
              </Text>
            </TouchableOpacity>
          ))}
          <TouchableOpacity onPress={handleNewCircle} style={[styles.pill, styles.newCirclePill]}>
            <Text style={[styles.pillText, styles.newCirclePillText]}>+ New circle</Text>
          </TouchableOpacity>
        </ScrollView>

        {customCircles.includes(activeCircle) && (
          <View style={styles.circleManageRow}>
            <TouchableOpacity onPress={() => setCircleNameTarget(activeCircle)}>
              <Text style={styles.circleManageText}>Rename</Text>
            </TouchableOpacity>
            <Text style={styles.circleManageDot}>·</Text>
            <TouchableOpacity onPress={() => handleDeleteCircle(activeCircle)}>
              <Text style={[styles.circleManageText, styles.circleManageDelete]}>Delete circle</Text>
            </TouchableOpacity>
          </View>
        )}

        <View style={styles.contactList}>
          {displayedContacts.map(contact => (
             <TouchableOpacity 
               key={contact.id} 
               style={styles.contactCard}
               activeOpacity={0.7}
               onPress={() => setSelectedContact(contact)}
             >
                <View style={styles.avatarPlaceholder}>
                  {contact.avatarUrl ? (
                     <Image source={{uri: contact.avatarUrl}} style={{width: 50, height: 50, borderRadius: 25}} />
                  ) : (
                     <Text style={styles.avatarText}>{contact.name.charAt(0)}</Text>
                  )}
                </View>
                <View style={styles.contactInfo}>
                  <Text style={styles.contactName}>{contact.name}</Text>
                  {contact.isAppUser ? (
                    <View style={styles.circleTagRow}>
                      {contact.circleTags.filter(tag => !hiddenCircles.has(tag)).map(tag => {
                        const color = circleTagColor(tag, customCircles);
                        return (
                          <View
                            key={tag}
                            style={[styles.circleTagPill, { borderColor: color, backgroundColor: `${color}33` }]}
                          >
                            <Text style={[styles.circleTagText, { color }]}>{tag}</Text>
                          </View>
                        );
                      })}
                    </View>
                  ) : (
                    <Text style={styles.inviteText}>
                      {formatShortDate(contact.createdAt)
                        ? `Pending — invited ${formatShortDate(contact.createdAt)}`
                        : "Pending — hasn't joined yet"}
                    </Text>
                  )}
                </View>
  
                {contact.sharedLocation && (
                  <View style={styles.locationBadge}>
                     <Text style={styles.locationTitle}>Nearby</Text>
                     <Text style={styles.locationText}>{contact.sharedLocation}</Text>
                  </View>
                )}
             </TouchableOpacity>
          ))}
          {displayedContacts.length === 0 && (
            <Text style={styles.emptyText}>{"You haven't added anyone to this circle yet."}</Text>
          )}
        </View>
      </ScrollView>

      {/* Move Contact Modal */}
      <Modal 
        visible={!!selectedContact} 
        animationType="fade" 
        transparent={true}
        onRequestClose={() => setSelectedContact(null)}
      >
        <View style={styles.overlay}>
          <View style={styles.actionSheet}>
            <ScrollView showsVerticalScrollIndicator={false}>
            <Text style={styles.sheetTitle}>{selectedContact?.name}</Text>
            {/* Concrete about the actual mechanism, matching the bar CircleShareSelector sets
                elsewhere (trips.tsx's "Lets people in these circles see you're heading here on
                these dates..."). Direction matters here specifically because it's easy to read
                backwards: filing someone under "Work" doesn't limit what THEY see of YOU — it's
                the other way around, and it's contingent on THEIR own separate opt-in. See gap
                #2 in docs/circles-feature-proposal.md. */}
            <Text style={styles.sheetSubtitle}>
              This is about what you can see of them, not what they can see of you. If
              they&apos;ve separately shared their home city or a trip with a circle you put
              them in here, you&apos;ll see it (like &quot;near you right now&quot;) — it has
              no effect on your own privacy. Tap to toggle — they can be in more than one circle.
            </Text>
            {!selectedContact?.isAppUser && (
              <Text style={styles.sheetPendingNote}>
                They haven&apos;t joined Odys.ai yet, so none of this applies until they do — this just files them for later.
              </Text>
            )}

            <View style={styles.sheetOptionsBounds}>
              {circles.map(circle => {
                // The contact's OWN current circle(s), not the page's active filter tab —
                // that was the bug: filtering/highlighting against `activeCircle` meant
                // viewing the default "All" tab (which never equals a real circle name)
                // showed every option with nothing marked as selected, regardless of the
                // contact's actual assignment.
                const isCurrent = !!selectedContact?.circleTags?.includes(circle);
                return (
                  <TouchableOpacity
                    key={circle}
                    style={[styles.sheetOption, isCurrent && styles.sheetOptionActive]}
                    onPress={() => handleToggleContactCircle(selectedContact!.id, circle)}
                  >
                    <Text style={[styles.sheetOptionText, isCurrent && styles.sheetOptionTextActive]}>
                      {isCurrent ? '✓  ' : ''}{circle}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {!selectedContact?.isAppUser && (
              <TouchableOpacity
                onPress={() => selectedContact && handleResendInvite(selectedContact)}
                style={styles.resendButton}
              >
                <Text style={styles.resendButtonText}>Resend Invite</Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              onPress={() => selectedContact && handleRemoveContact(selectedContact)}
              style={styles.removeButton}
            >
              <Text style={styles.removeButtonText}>
                {selectedContact?.isAppUser ? 'Remove Friend' : 'Remove Invite'}
              </Text>
            </TouchableOpacity>
            </ScrollView>

            <TouchableOpacity onPress={() => setSelectedContact(null)} style={styles.sheetCloseButton}>
              <Text style={styles.sheetCloseText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Accept Friend Request — circle picker. Reuses the same action-sheet visual pattern
          (and the same maxHeight/paddingTop/ScrollView-wrap fix) as the Move Contact modal
          above, but drives handleConfirmAcceptCircle instead — this is the recipient's own,
          independent circle_tag choice for the sender (the sender already picked theirs when
          they sent the request). */}
      <Modal
        visible={!!respondingRequest}
        animationType="fade"
        transparent={true}
        onRequestClose={() => setRespondingRequest(null)}
      >
        <View style={styles.overlay}>
          <View style={styles.actionSheet}>
            <ScrollView showsVerticalScrollIndicator={false}>
            <Text style={styles.sheetTitle}>Add {respondingRequest?.from_user_id?.full_name || respondingRequest?.from_user_id?.email}</Text>
            <Text style={styles.sheetSubtitle}>Which circle should they go in?</Text>

            <View style={styles.sheetOptionsBounds}>
              {circles.map(circle => (
                <TouchableOpacity
                  key={circle}
                  style={styles.sheetOption}
                  onPress={() => handleConfirmAcceptCircle(circle)}
                >
                  <Text style={styles.sheetOptionText}>{circle}</Text>
                </TouchableOpacity>
              ))}
            </View>
            </ScrollView>

            <TouchableOpacity onPress={() => setRespondingRequest(null)} style={styles.cancelButton}>
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <CircleNameModal
        visible={circleNameTarget !== null}
        title={circleNameTarget ? `Rename "${circleNameTarget}"` : 'New circle'}
        initialName={circleNameTarget ?? ''}
        saveLabel={circleNameTarget ? 'Rename' : 'Create'}
        onSave={handleSaveCircleName}
        onClose={() => setCircleNameTarget(null)}
      />

      {/* Invite Modal */}
      <Modal 
        visible={showInviteModal} 
        animationType="slide" 
        presentationStyle="pageSheet"
        onRequestClose={() => setShowInviteModal(false)}
      >
        <View style={[styles.modalContainer, { paddingTop: insets.top + 16 }]}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>{addMode === 'invite' ? 'Invite a Contact' : 'Add a Friend'}</Text>
            <TouchableOpacity onPress={() => setShowInviteModal(false)} style={styles.closeButton}>
              <Text style={styles.closeButtonText}>Close</Text>
            </TouchableOpacity>
          </View>

          {/* Two distinct flows, deliberately not merged: "Invite" creates an unlinked,
              unilateral Contact for someone who hasn't joined Odys.ai yet (unchanged from
              before). "Add Friend" sends a real friend request to someone who already has an
              account — it only becomes a Contact (for both sides) once they accept. */}
          <View style={styles.modeToggleRow}>
            <TouchableOpacity
              style={[styles.modeToggleBtn, addMode === 'invite' && styles.modeToggleBtnActive]}
              onPress={() => setAddMode('invite')}
            >
              <Text style={[styles.modeToggleText, addMode === 'invite' && styles.modeToggleTextActive]}>Invite by Email</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.modeToggleBtn, addMode === 'friend' && styles.modeToggleBtnActive]}
              onPress={() => setAddMode('friend')}
            >
              <Text style={[styles.modeToggleText, addMode === 'friend' && styles.modeToggleTextActive]}>Add Friend</Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.modalSubtitle}>
            {addMode === 'invite'
              ? "Add someone by email. Once they join Odys.ai, you'll be able to invite them to shared events."
              : "Send a friend request to someone who's already on Odys.ai. They'll need to accept before you show up in each other's Circles."}
          </Text>

          <Text style={styles.inputLabel}>Email Address</Text>
          <TextInput
            style={styles.textInput}
            placeholder="friend@example.com"
            placeholderTextColor="#64748B"
            keyboardType="email-address"
            autoCapitalize="none"
            value={inviteEmail}
            onChangeText={setInviteEmail}
          />

          {addMode === 'friend' && (
            <>
              <Text style={styles.inputLabel}>File them under</Text>
              <View style={[styles.pillScroller, { marginBottom: 32 }]}>
                {circles.map(circle => (
                  <TouchableOpacity
                    key={circle}
                    onPress={() => setFriendCircleTag(circle)}
                    style={[styles.pill, friendCircleTag === circle && styles.activePill]}
                  >
                    <Text style={[styles.pillText, friendCircleTag === circle && styles.activePillText]}>{circle}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </>
          )}

          <TouchableOpacity
            style={styles.submitInviteBtn}
            onPress={addMode === 'invite' ? handleSendInvite : handleSendFriendRequest}
            disabled={sendingFriendRequest}
          >
             <Text style={styles.submitInviteBtnText}>
               {addMode === 'invite' ? 'Send Invitation' : (sendingFriendRequest ? 'Sending…' : 'Send Friend Request')}
             </Text>
          </TouchableOpacity>
        </View>
      </Modal>

    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0A0A' },
  // paddingTop is overridden inline with useSafeAreaInsets().top (see render) so the header
  // clears the device's actual status bar/notch instead of a hardcoded guess.
  scrollContent: { padding: 24, paddingBottom: 100 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 32, marginTop: 10 },
  headerTextContainer: { flex: 1, paddingRight: 16 },
  title: { color: '#FFFFFF', fontSize: 32, fontWeight: '800', marginBottom: 8 },
  subtitle: { color: '#94A3B8', fontSize: 16 },
  addButton: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#3B82F6', justifyContent: 'center', alignItems: 'center', shadowColor: '#3B82F6', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.4, shadowRadius: 8, elevation: 5 },
  addButtonText: { color: '#FFFFFF', fontSize: 28, fontWeight: '400', lineHeight: 30, marginTop: Platform.OS === 'ios' ? -2 : 0 },
  // Reuses the app's existing #3B82F6 accent (already used for locationBadge below) rather
  // than trips.tsx's green nearby-bubble treatment, so "near me" reads as this screen's own
  // visual language rather than importing trips.tsx's.
  nearbySection: { marginBottom: 32 },
  nearbySectionTitle: { color: '#94A3B8', fontSize: 12, fontWeight: '800', textTransform: 'uppercase', marginBottom: 12, letterSpacing: 0.5 },
  nearbyRow: { flexDirection: 'row', gap: 10 },
  nearbyCard: { backgroundColor: 'rgba(59, 130, 246, 0.12)', borderWidth: 1, borderColor: '#3B82F6', borderRadius: 16, paddingHorizontal: 16, paddingVertical: 12 },
  nearbyCardName: { color: '#93C5FD', fontWeight: '800', fontSize: 14 },
  nearbyCardSub: { color: '#60A5FA', fontSize: 11, marginTop: 2, textTransform: 'uppercase', letterSpacing: 0.3 },
  pillScroller: { flexDirection: 'row', marginBottom: 32, maxHeight: 50 },
  pill: { paddingHorizontal: 20, height: 40, borderRadius: 20, backgroundColor: '#1E293B', marginRight: 12, borderWidth: 1, borderColor: '#334155', justifyContent: 'center' },
  activePill: { backgroundColor: '#3B82F6', borderColor: '#3B82F6' },
  pillText: { color: '#94A3B8', fontWeight: '600', fontSize: 14 },
  activePillText: { color: '#FFFFFF' },
  newCirclePill: { borderStyle: 'dashed', backgroundColor: 'transparent', borderColor: '#475569' },
  newCirclePillText: { color: '#94A3B8' },
  // Sits under the pill row, which carries its own 32px bottom margin.
  circleManageRow: { flexDirection: 'row', alignItems: 'center', marginTop: -20, marginBottom: 20 },
  circleManageText: { color: '#60A5FA', fontSize: 14, fontWeight: '600' },
  circleManageDot: { color: '#475569', marginHorizontal: 10 },
  circleManageDelete: { color: '#F87171' },
  contactList: { gap: 16 },
  contactCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#0F172A', padding: 16, borderRadius: 16, borderWidth: 1, borderColor: '#1E293B' },
  avatarPlaceholder: { width: 50, height: 50, borderRadius: 25, backgroundColor: '#3B82F6', justifyContent: 'center', alignItems: 'center', marginRight: 16 },
  avatarText: { color: '#FFFFFF', fontSize: 20, fontWeight: 'bold' },
  contactInfo: { flex: 1 },
  contactName: { color: '#F8FAFC', fontSize: 18, fontWeight: '700', marginBottom: 4 },
  // Replaced the old single generic "Odys.ai User" badge — an accepted contact now shows a
  // small pill per circle they're actually tagged in (see circleTagColor above).
  circleTagRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 },
  circleTagPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8, borderWidth: 1 },
  circleTagText: { fontSize: 11, fontWeight: 'bold' },
  requestEmailText: { color: '#94A3B8', fontSize: 13, marginTop: 1 },
  inviteText: { color: '#64748B', fontSize: 13, marginTop: 4 },
  locationBadge: { backgroundColor: 'rgba(59, 130, 246, 0.15)', padding: 12, paddingVertical: 10, borderRadius: 12, alignItems: 'center', justifyContent: 'center', borderLeftWidth: 3, borderLeftColor: '#3B82F6', marginLeft: 12 },
  locationTitle: { color: '#3B82F6', fontSize: 11, fontWeight: '800', marginBottom: 2, textTransform: 'uppercase' },
  locationText: { color: '#DBEAFE', fontSize: 12, fontWeight: '600' },
  emptyText: { color: '#64748B', fontStyle: 'italic', textAlign: 'center', marginTop: 20 },
  
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  // Value now lives in components/ui/dark-action-sheet-style.ts (was byte-for-byte duplicated
  // with trips.tsx's `darkActionSheet` — see CHANGELOG.md's cleanliness-audit entry).
  actionSheet: darkActionSheetStyle,
  sheetTitle: { color: '#FFF', fontSize: 22, fontWeight: '800', marginBottom: 6, textAlign: 'center' },
  sheetSubtitle: { color: '#94A3B8', fontSize: 15, marginBottom: 28, textAlign: 'center' },
  sheetOptionsBounds: { backgroundColor: '#1E293B', borderRadius: 16, overflow: 'hidden' },
  sheetOption: { paddingVertical: 18, borderBottomWidth: 1, borderBottomColor: '#334155', alignItems: 'center' },
  sheetOptionActive: { backgroundColor: 'rgba(59, 130, 246, 0.15)' },
  sheetOptionText: { color: '#3B82F6', fontSize: 18, fontWeight: '700' },
  sheetOptionTextActive: { color: '#93C5FD' },
  sheetPendingNote: { color: '#64748B', fontSize: 12, marginTop: -14, marginBottom: 20, textAlign: 'center', lineHeight: 17, fontStyle: 'italic' },
  // Distinct from cancelButton/cancelText (still used by the Accept Friend Request sheet
  // below, which really is a cancel) — circle toggles and the resend/remove actions in this
  // sheet apply immediately as they're tapped, same live-apply pattern as
  // CircleShareSelector's onToggle in profile.tsx, so "Cancel" would be misleading here:
  // there's nothing left to cancel by the time this button is visible.
  sheetCloseButton: { marginTop: 16, paddingVertical: 18, borderRadius: 16, backgroundColor: '#1E293B', alignItems: 'center' },
  sheetCloseText: { color: '#94A3B8', fontSize: 18, fontWeight: '800' },
  resendButton: { marginTop: 20, paddingVertical: 16, borderRadius: 16, backgroundColor: 'rgba(59, 130, 246, 0.12)', borderWidth: 1, borderColor: '#3B82F6', alignItems: 'center' },
  resendButtonText: { color: '#3B82F6', fontSize: 16, fontWeight: '800' },
  removeButton: { marginTop: 12, paddingVertical: 16, borderRadius: 16, backgroundColor: 'rgba(239, 68, 68, 0.12)', borderWidth: 1, borderColor: '#EF4444', alignItems: 'center' },
  removeButtonText: { color: '#EF4444', fontSize: 16, fontWeight: '800' },
  cancelButton: { marginTop: 16, paddingVertical: 18, borderRadius: 16, backgroundColor: '#1E293B', alignItems: 'center' },
  cancelText: { color: '#EF4444', fontSize: 18, fontWeight: '800' },

  // paddingTop is overridden inline with useSafeAreaInsets().top (see render) so the modal
  // header clears the device's actual status bar/notch instead of a hardcoded guess.
  modalContainer: { flex: 1, backgroundColor: '#0F172A', padding: 24 },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 },
  modalTitle: { color: '#FFF', fontSize: 24, fontWeight: 'bold' },
  closeButton: { padding: 8 },
  closeButtonText: { color: '#3B82F6', fontSize: 16, fontWeight: '600' },
  modalSubtitle: { color: '#94A3B8', fontSize: 15, lineHeight: 22, marginBottom: 32 },
  inputLabel: { color: '#E2E8F0', fontSize: 14, fontWeight: '600', marginBottom: 8 },
  textInput: { backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155', borderRadius: 12, padding: 16, color: '#FFF', fontSize: 16, marginBottom: 32 },
  submitInviteBtn: { backgroundColor: '#10B981', paddingVertical: 16, borderRadius: 12, alignItems: 'center' },
  submitInviteBtnText: { color: '#FFF', fontSize: 16, fontWeight: 'bold' },

  modeToggleRow: { flexDirection: 'row', backgroundColor: '#1E293B', borderRadius: 12, padding: 4, marginBottom: 24 },
  modeToggleBtn: { flex: 1, paddingVertical: 10, borderRadius: 9, alignItems: 'center' },
  modeToggleBtnActive: { backgroundColor: '#3B82F6' },
  modeToggleText: { color: '#94A3B8', fontWeight: '600', fontSize: 14 },
  modeToggleTextActive: { color: '#FFFFFF' },

  requestsSection: { marginBottom: 32 },
  requestsBadgeRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 16, gap: 10 },
  requestsBadge: { backgroundColor: '#EF4444', minWidth: 24, height: 24, borderRadius: 12, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 6 },
  requestsBadgeText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  requestsSectionTitle: { color: '#F8FAFC', fontSize: 18, fontWeight: '800' },
  requestCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#0F172A', padding: 16, borderRadius: 16, borderWidth: 1, borderColor: '#1E293B', marginBottom: 12 },
  requestActions: { gap: 8 },
  acceptBtn: { backgroundColor: '#10B981', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 10 },
  declineBtn: { backgroundColor: '#334155', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 10 },
  requestActionText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700', textAlign: 'center' }
});
