# Results belong to a side, and a paused game is one play

A play's result belongs to its **sides**. A side is whoever wins or loses together in that play: four sides of one in Catan, two in Codenames, a single side with everyone on it in Pandemic. A side has a score, a placement and an outcome: won, lost, drew or not recorded. A game stopped one night and finished another is one play with several **sittings**, not several plays.

The schema had two overlapping homes for a result when this was decided: a score, a placement and a win flag on each player, and a separate result record (`GamePlayResult`) holding a kind of result and JSON. Nothing read or wrote either one, so the shape could be chosen freely. It has to serve someone who records "Sam won" and nothing else, and an official recorder at a large event who writes down every round. It also has to answer how often a user played with or against someone at a given game, and how those plays ended. The decision was made in #666.

- **The side is the one home of a result.** A score shared by a group, such as Hanabi's, is stored once. The win flag gives way to an outcome, because a yes or no can't say that a game was drawn, and an outcome that isn't recorded differs from a loss.
- **A player follows their side's outcome unless given their own.** A robber killed in Bank Heist can lose although the robbers win, and a villager killed in Werewolf wins with the village. So being eliminated is a fact of its own and never implies a loss.
- **With and against come from sides.** Two players on one side played with each other, and players on different sides played against each other. A spectator or a game master is on no side, and counts as neither.
- **A side lasts for one play.** Its name is a label. "Men" and "Women" on two plays are not the same group, since who is in them depends on who came. A group that lasts is a campaign's members.
- **A play has sittings.** The date, the venue, the table, the length and who was present belong to a sitting, so a play can appear in the recap of each night it was played. The rounds of a paused game stay together, and it counts once. A campaign is different: it is many plays, each with its own result or none.
- **The final result is recorded as stated.** Scores by round or category, and the log of what happened, explain a result and never replace it. Nobody has to record the parts to record the total, and a total that disagrees with its parts is shown, not refused.

## Considered options

- **The result on each player, with a team as a name.** The simplest shape, and close to what the schema had. A team's score would be repeated on each member, so a reader couldn't tell a player's own 40 points from their team's. A group playing a cooperative game would look the same as opponents who all lost, so with and against couldn't be told apart. Rejected.
- **Result records as the source, with the player's fields as a summary.** It handles rounds from the first day, which is its best argument. Every simple play would pay for it, and the summary could drift from the records. Rejected.
- **Linked plays for a paused game,** which the schema had (`continuedFrom`). It needs no new table. It counts one game as two, splits its rounds between two records, and leaves the first with no result. Rejected.
- **A side only when there is a team.** It saves a row for each player in a game without teams. Every reader would then look for a result in two places, which is the problem being solved. Rejected.

## Consequences

- Every play has sides, even when each holds one player. A play sent without sides gets one for each person playing, so someone recording a simple play never has to know about them.
- That default is wrong for a cooperative game: until someone puts the players on one side, they count as opponents. This is accepted, because leaving the sides unknown would keep most simple plays out of every with and against count. A client can suggest "everyone together" for a cooperative game, and correcting the sides corrects the counts.
- Statistics read a player's outcome in one order: their own if they have one, then their side's, then one worked out from placements.
- An outcome is worked out from placements only when the play is completed, has two or more sides and has placements but no stated outcome. Sides in first place won and the rest lost, and sides tied for first share the win unless a draw is stated. It is worked out when read and never stored, so correcting a placement corrects the winner. The server never works out a winner from scores, because the lowest score wins some games.
- A play can be played at more than one event, because a weekly game night is a series of separate events. Whatever decides who may read, edit or delete a play has to allow for that.
- A game whose players win or lose separately while playing together, such as Dead of Winter, fits only through the players' own outcomes.
